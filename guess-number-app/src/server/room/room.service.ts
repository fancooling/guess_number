import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  DocumentReference,
  DocumentSnapshot,
  Transaction,
} from '@google-cloud/firestore';
import { nanoid } from 'nanoid';
import { FirestoreService } from '../firestore/firestore.service';
import { GameService } from '../game/game.service';
import { Room, RoomGuessResult } from '../../common/types/room';
import { LengthStats } from '../../common/types/player';

export const TURN_DURATION_MS = 60_000;
export const STALE_PLAYER_MS = 120_000;
export const MAX_PLAYERS = 3;

const DEFAULT_STATS = (): { [key: number]: LengthStats } => ({
  3: { wins: 0, totalGuesses: 0 },
  4: { wins: 0, totalGuesses: 0 },
  5: { wins: 0, totalGuesses: 0 },
});

@Injectable()
export class RoomService {
  constructor(
    private firestore: FirestoreService,
    private gameService: GameService,
  ) {}

  private roomRef(roomId: string) {
    return this.firestore.collection('rooms').doc(roomId);
  }

  private secretRef(roomId: string) {
    return this.firestore
      .collection('rooms')
      .doc(roomId)
      .collection('private')
      .doc('secret');
  }

  private playerRef(uid: string) {
    return this.firestore.collection('players').doc(uid);
  }

  private validateLength(length: number): void {
    if (!Number.isInteger(length) || length < 1 || length > 10) {
      throw new BadRequestException('Length must be an integer between 1 and 10');
    }
  }

  private shuffle<T>(items: T[]): T[] {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  private sanitizeRoom(room: Room): Room {
    if (!room.gameState) {
      return { ...room };
    }
    const { targetNumber: _ignored, ...safeGameState } = room.gameState as any;
    return {
      ...room,
      gameState: safeGameState,
    };
  }

  private removePlayersFromRoom(
    room: Room,
    removedIds: ReadonlySet<string>,
    now: number,
  ): Room {
    const remainingPlayers = room.players.filter((p) => !removedIds.has(p.uid));
    let updatedGameState = room.gameState ? { ...room.gameState } : undefined;

    if (updatedGameState && removedIds.size > 0) {
      const oldOrder = updatedGameState.turnOrder;
      const newTurnOrder = oldOrder.filter((id) => !removedIds.has(id));
      updatedGameState.turnOrder = newTurnOrder;

      if (
        room.status === 'playing' &&
        removedIds.has(updatedGameState.currentTurnPlayerId) &&
        newTurnOrder.length > 0
      ) {
        const remainingSet = new Set(newTurnOrder);
        const oldIdx = oldOrder.indexOf(updatedGameState.currentTurnPlayerId);
        let nextTurnPlayerId = newTurnOrder[0];

        if (oldIdx >= 0 && oldOrder.length > 0) {
          for (let step = 1; step <= oldOrder.length; step++) {
            const candidate = oldOrder[(oldIdx + step) % oldOrder.length];
            if (remainingSet.has(candidate)) {
              nextTurnPlayerId = candidate;
              break;
            }
          }
        }

        updatedGameState.currentTurnPlayerId = nextTurnPlayerId;
        updatedGameState.turnStartedAt = now;
        updatedGameState.turnExpiresAt = now + TURN_DURATION_MS;
      }
    }

    return {
      ...room,
      players: remainingPlayers,
      ...(updatedGameState ? { gameState: updatedGameState } : {}),
      updatedAt: now,
    };
  }

  private async startNewRoundInTx(
    tx: Transaction,
    rRef: DocumentReference,
    roomId: string,
    uid: string,
    current: Room,
    length: number,
  ): Promise<Room> {
    const now = Date.now();
    const stalePlayers = current.players.filter(
      (p) =>
        p.uid !== current.creatorId &&
        now - (p.lastSeen ?? current.updatedAt) > STALE_PLAYER_MS,
    );
    const staleRefs = stalePlayers.map((p) => this.playerRef(p.uid));
    const staleSnaps =
      staleRefs.length > 0
        ? await Promise.all(staleRefs.map((ref) => tx.get(ref)))
        : [];

    const staleIds = new Set(stalePlayers.map((p) => p.uid));
    const activePlayers = current.players.filter((p) => !staleIds.has(p.uid));
    if (activePlayers.length < 1) {
      throw new BadRequestException('Not enough players');
    }

    const targetNumber = this.gameService.generateNumber(length);
    const turnOrder = this.shuffle(activePlayers.map((p) => p.uid));
    const updatedPlayers = activePlayers.map((p) =>
      p.uid === uid ? { ...p, lastSeen: now } : p,
    );

    for (let i = 0; i < staleSnaps.length; i++) {
      if (
        staleSnaps[i].exists &&
        staleSnaps[i].data()?.['currentRoomId'] === roomId
      ) {
        tx.update(staleRefs[i], { currentRoomId: null });
      }
    }

    const updatedRoom: Room = {
      ...current,
      status: 'playing',
      players: updatedPlayers,
      gameState: {
        length,
        currentTurnPlayerId: turnOrder[0],
        turnOrder,
        turnStartedAt: now,
        turnExpiresAt: now + TURN_DURATION_MS,
        history: [],
      },
      updatedAt: now,
    };

    tx.set(this.secretRef(roomId), { targetNumber });
    tx.set(rRef, updatedRoom);
    return updatedRoom;
  }

  // === Read ===

  async getRoom(roomId: string): Promise<Room | null> {
    const snap = await this.roomRef(roomId).get();
    if (!snap.exists) return null;
    return this.sanitizeRoom(snap.data() as Room);
  }

  // === Create ===

  async createRoom(
    uid: string,
    fallbackDisplayName: string,
    name: string,
  ): Promise<Room> {
    if (typeof name !== 'string') {
      throw new BadRequestException('Room name must be a string');
    }
    const trimmedName = name.trim();
    if (!trimmedName || trimmedName.length > 40) {
      throw new BadRequestException('Room name must be 1-40 characters');
    }

    // Verify player account exists and leave any existing room cleanly before creating a new one
    const existingPlayerSnap = await this.playerRef(uid).get();
    if (!existingPlayerSnap.exists) {
      throw new UnauthorizedException('Player account not found');
    }
    const existingRoomId =
      (existingPlayerSnap.data()?.['currentRoomId'] as string | null) ?? null;
    if (existingRoomId) {
      await this.leaveRoom(uid, existingRoomId);
    }

    const roomId = nanoid(10);

    const room = await this.firestore.runTransaction(async (tx) => {
      const pRef = this.playerRef(uid);
      const pSnap = await tx.get(pRef);
      if (!pSnap.exists) {
        throw new UnauthorizedException('Player account not found');
      }
      const displayName =
        (pSnap.data()?.['displayName'] as string) || fallbackDisplayName;

      const now = Date.now();
      const newRoom: Room = {
        id: roomId,
        name: trimmedName,
        creatorId: uid,
        creatorName: displayName,
        status: 'waiting',
        players: [{ uid, displayName, lastSeen: now }],
        createdAt: now,
        updatedAt: now,
      };

      tx.set(this.roomRef(roomId), newRoom);
      tx.update(pRef, { currentRoomId: roomId });

      return newRoom;
    });

    return this.sanitizeRoom(room);
  }

  // === Join ===

  async joinRoom(
    uid: string,
    fallbackDisplayName: string,
    roomId: string,
  ): Promise<Room> {
    const result = await this.firestore.runTransaction(async (tx) => {
      const rRef = this.roomRef(roomId);
      const pRef = this.playerRef(uid);
      const [roomSnap, playerSnap] = await Promise.all([
        tx.get(rRef),
        tx.get(pRef),
      ]);

      if (!playerSnap.exists) {
        throw new UnauthorizedException('Player account not found');
      }

      if (!roomSnap.exists) {
        throw new NotFoundException('Room does not exist');
      }

      const room = roomSnap.data() as Room;
      const now = Date.now();

      // Check if creator is stale (> 2 min); if so, clean up the target room without touching caller's prior room
      const creator = room.players.find((p) => p.uid === room.creatorId);
      const creatorLastSeen = creator?.lastSeen ?? room.updatedAt;
      if (!creator || now - creatorLastSeen > STALE_PLAYER_MS) {
        const otherPlayerRefs = room.players
          .filter((p) => p.uid !== uid)
          .map((p) => this.playerRef(p.uid));
        const otherPlayerSnaps =
          otherPlayerRefs.length > 0
            ? await Promise.all(otherPlayerRefs.map((ref) => tx.get(ref)))
            : [];

        tx.delete(rRef);
        tx.delete(this.secretRef(roomId));
        if (playerSnap.data()?.['currentRoomId'] === roomId) {
          tx.update(pRef, { currentRoomId: null });
        }
        for (let i = 0; i < otherPlayerSnaps.length; i++) {
          const snap = otherPlayerSnaps[i];
          if (snap.exists && snap.data()?.['currentRoomId'] === roomId) {
            tx.update(otherPlayerRefs[i], { currentRoomId: null });
          }
        }
        return { staleDeleted: true as const };
      }

      if (room.status !== 'waiting') {
        throw new BadRequestException('Game already in progress');
      }
      if (room.players.some((p) => p.uid === uid)) {
        throw new BadRequestException('Already in this room');
      }

      // Identify stale non-creator players in target room before checking capacity
      const staleOthers = room.players.filter(
        (p) =>
          p.uid !== room.creatorId &&
          now - (p.lastSeen ?? room.updatedAt) > STALE_PLAYER_MS,
      );
      const staleIdSet = new Set(staleOthers.map((p) => p.uid));
      const activePlayers = room.players.filter((p) => !staleIdSet.has(p.uid));

      if (activePlayers.length >= MAX_PLAYERS) {
        throw new BadRequestException('Room is full');
      }

      // === All remaining reads MUST happen before any writes ===
      const staleRefs = staleOthers.map((p) => this.playerRef(p.uid));
      const priorRoomId =
        (playerSnap.data()?.['currentRoomId'] as string | null) ?? null;
      const shouldLeavePrior = Boolean(priorRoomId && priorRoomId !== roomId);
      const priorRoomRef = shouldLeavePrior ? this.roomRef(priorRoomId!) : null;

      const [staleSnaps, priorRoomSnap] = await Promise.all([
        staleRefs.length > 0
          ? Promise.all(staleRefs.map((ref) => tx.get(ref)))
          : Promise.resolve([]),
        priorRoomRef ? tx.get(priorRoomRef) : Promise.resolve(null),
      ]);

      const priorRoom =
        priorRoomSnap && priorRoomSnap.exists
          ? (priorRoomSnap.data() as Room)
          : null;

      let priorOtherRefs: ReturnType<RoomService['playerRef']>[] = [];
      let priorOtherSnaps: DocumentSnapshot[] = [];
      if (priorRoom && priorRoom.creatorId === uid) {
        priorOtherRefs = priorRoom.players
          .filter((p) => p.uid !== uid)
          .map((p) => this.playerRef(p.uid));
        if (priorOtherRefs.length > 0) {
          priorOtherSnaps = await Promise.all(
            priorOtherRefs.map((ref) => tx.get(ref)),
          );
        }
      }

      // === Write phase (target room validated; atomically leave prior room & join target room) ===
      if (priorRoom && priorRoomRef) {
        if (priorRoom.creatorId === uid) {
          tx.delete(priorRoomRef);
          tx.delete(this.secretRef(priorRoomId!));
          for (let i = 0; i < priorOtherSnaps.length; i++) {
            if (
              priorOtherSnaps[i].exists &&
              priorOtherSnaps[i].data()?.['currentRoomId'] === priorRoomId
            ) {
              tx.update(priorOtherRefs[i], { currentRoomId: null });
            }
          }
        } else if (priorRoom.players.some((p) => p.uid === uid)) {
          const updatedPriorRoom = this.removePlayersFromRoom(
            priorRoom,
            new Set([uid]),
            now,
          );
          tx.set(priorRoomRef, updatedPriorRoom);
        }
      }

      for (let i = 0; i < staleSnaps.length; i++) {
        if (
          staleSnaps[i].exists &&
          staleSnaps[i].data()?.['currentRoomId'] === roomId
        ) {
          tx.update(staleRefs[i], { currentRoomId: null });
        }
      }

      const displayName =
        (playerSnap.data()?.['displayName'] as string) || fallbackDisplayName;

      const updatedRoom: Room = {
        ...room,
        players: [...activePlayers, { uid, displayName, lastSeen: now }],
        updatedAt: now,
      };

      tx.set(rRef, updatedRoom);
      tx.update(pRef, { currentRoomId: roomId });

      return { staleDeleted: false as const, room: updatedRoom };
    });

    if (result.staleDeleted) {
      throw new NotFoundException('Room has expired');
    }

    return this.sanitizeRoom(result.room);
  }

  // === Leave ===

  async leaveRoom(
    uid: string,
    roomIdArg?: string,
  ): Promise<{ room: Room | null; deleted: boolean; roomId: string | null }> {
    let roomId = roomIdArg || null;
    if (!roomId) {
      const pSnap = await this.playerRef(uid).get();
      roomId = pSnap.exists
        ? ((pSnap.data()?.['currentRoomId'] as string | null) ?? null)
        : null;
    }

    if (!roomId) {
      return { room: null, deleted: false, roomId: null };
    }

    const targetRoomId = roomId;

    return this.firestore.runTransaction(async (tx) => {
      const rRef = this.roomRef(targetRoomId);
      const callerRef = this.playerRef(uid);
      const [roomSnap, callerSnap] = await Promise.all([
        tx.get(rRef),
        tx.get(callerRef),
      ]);

      if (!roomSnap.exists) {
        if (
          callerSnap.exists &&
          callerSnap.data()?.['currentRoomId'] === targetRoomId
        ) {
          tx.update(callerRef, { currentRoomId: null });
        }
        return { room: null, deleted: false, roomId: targetRoomId };
      }

      const room = roomSnap.data() as Room;

      if (room.creatorId === uid) {
        // Creator leaves -> delete room + private/secret + clear all players' currentRoomId
        const otherRefs = room.players
          .filter((p) => p.uid !== uid)
          .map((p) => this.playerRef(p.uid));
        const otherSnaps =
          otherRefs.length > 0
            ? await Promise.all(otherRefs.map((ref) => tx.get(ref)))
            : [];

        tx.delete(rRef);
        tx.delete(this.secretRef(targetRoomId));

        if (
          callerSnap.exists &&
          callerSnap.data()?.['currentRoomId'] === targetRoomId
        ) {
          tx.update(callerRef, { currentRoomId: null });
        }
        for (let i = 0; i < otherSnaps.length; i++) {
          if (
            otherSnaps[i].exists &&
            otherSnaps[i].data()?.['currentRoomId'] === targetRoomId
          ) {
            tx.update(otherRefs[i], { currentRoomId: null });
          }
        }

        return { room: null, deleted: true, roomId: targetRoomId };
      }

      // Non-creator leaves
      if (
        callerSnap.exists &&
        callerSnap.data()?.['currentRoomId'] === targetRoomId
      ) {
        tx.update(callerRef, { currentRoomId: null });
      }

      if (!room.players.some((p) => p.uid === uid)) {
        return {
          room: this.sanitizeRoom(room),
          deleted: false,
          roomId: targetRoomId,
        };
      }

      const updatedRoom = this.removePlayersFromRoom(
        room,
        new Set([uid]),
        Date.now(),
      );

      tx.set(rRef, updatedRoom);
      return {
        room: this.sanitizeRoom(updatedRoom),
        deleted: false,
        roomId: targetRoomId,
      };
    });
  }

  // === Start Game ===

  async startGame(uid: string, roomId: string, length: number): Promise<Room> {
    this.validateLength(length);

    const room = await this.firestore.runTransaction(async (tx) => {
      const rRef = this.roomRef(roomId);
      const roomSnap = await tx.get(rRef);

      if (!roomSnap.exists) {
        throw new NotFoundException('Room not found');
      }

      const current = roomSnap.data() as Room;
      if (current.creatorId !== uid) {
        throw new ForbiddenException('Only creator can start');
      }
      if (current.status !== 'waiting' && current.status !== 'finished') {
        throw new BadRequestException('Cannot start now');
      }

      return this.startNewRoundInTx(tx, rRef, roomId, uid, current, length);
    });

    return this.sanitizeRoom(room);
  }

  // === Make Guess ===

  async makeGuess(
    uid: string,
    roomId: string,
    guess: string,
  ): Promise<{ room: Room; isWin: boolean }> {
    if (typeof guess !== 'string' || !/^\d+$/.test(guess)) {
      throw new BadRequestException('Guess must contain only digits');
    }

    const txResult = await this.firestore.runTransaction(async (tx) => {
      const rRef = this.roomRef(roomId);
      const sRef = this.secretRef(roomId);
      const pRef = this.playerRef(uid);
      const [roomSnap, secretSnap, playerSnap] = await Promise.all([
        tx.get(rRef),
        tx.get(sRef),
        tx.get(pRef),
      ]);

      if (!roomSnap.exists) {
        throw new NotFoundException('Room not found');
      }

      const room = roomSnap.data() as Room;
      if (room.status !== 'playing' || !room.gameState) {
        throw new BadRequestException('No active game');
      }
      if (room.gameState.currentTurnPlayerId !== uid) {
        throw new ForbiddenException('Not your turn');
      }
      if (guess.length !== room.gameState.length) {
        throw new BadRequestException('Wrong guess length');
      }
      if (!secretSnap.exists || !secretSnap.data()?.['targetNumber']) {
        throw new BadRequestException('Game secret not found');
      }

      const targetNumber = secretSnap.data()!['targetNumber'] as string;
      const { greenLights, yellowLights } = this.gameService.evaluate(
        guess,
        targetNumber,
      );

      const now = Date.now();
      const player = room.players.find((p) => p.uid === uid);
      const playerName = player?.displayName || 'Unknown';

      const guessResult: RoomGuessResult = {
        playerId: uid,
        playerName,
        guess,
        greenLights,
        yellowLights,
        timestamp: now,
      };

      const history = [...room.gameState.history, guessResult];
      const isWin = greenLights === room.gameState.length;

      const updatedPlayers = room.players.map((p) =>
        p.uid === uid ? { ...p, lastSeen: now } : p,
      );

      let updatedRoom: Room;

      if (isWin) {
        const guessCount = history.filter((h) => h.playerId === uid).length;
        const length = room.gameState.length;

        updatedRoom = {
          ...room,
          status: 'finished',
          players: updatedPlayers,
          gameState: {
            ...room.gameState,
            history,
            winnerId: uid,
            winnerName: playerName,
          },
          updatedAt: now,
        };
        tx.delete(sRef);

        if (playerSnap.exists) {
          const playerData = playerSnap.data() || {};
          if (playerData['joinLeaderboard'] !== false) {
            const existingStats: { [key: number]: LengthStats } = playerData[
              'stats'
            ]
              ? { ...playerData['stats'] }
              : DEFAULT_STATS();

            const currentLengthStats = existingStats[length]
              ? { ...existingStats[length] }
              : { wins: 0, totalGuesses: 0 };

            currentLengthStats.wins += 1;
            currentLengthStats.totalGuesses += guessCount;
            existingStats[length] = currentLengthStats;

            const totalWins = Object.values(existingStats).reduce(
              (sum, s) => sum + (s?.wins || 0),
              0,
            );
            const roomWins = (playerData['roomWins'] || 0) + 1;

            tx.update(pRef, {
              stats: existingStats,
              totalWins,
              roomWins,
            });
          }
        }
      } else {
        const turnOrder = room.gameState.turnOrder;
        const currentIdx = turnOrder.indexOf(uid);
        const nextTurnPlayerId =
          turnOrder[(currentIdx + 1) % turnOrder.length];

        updatedRoom = {
          ...room,
          players: updatedPlayers,
          gameState: {
            ...room.gameState,
            history,
            currentTurnPlayerId: nextTurnPlayerId,
            turnStartedAt: now,
            turnExpiresAt: now + TURN_DURATION_MS,
          },
          updatedAt: now,
        };
      }

      tx.set(rRef, updatedRoom);
      return {
        room: updatedRoom,
        isWin,
      };
    });

    return {
      room: this.sanitizeRoom(txResult.room),
      isWin: txResult.isWin,
    };
  }

  // === Restart Game ===

  async restartGame(uid: string, roomId: string, length: number): Promise<Room> {
    this.validateLength(length);

    const room = await this.firestore.runTransaction(async (tx) => {
      const rRef = this.roomRef(roomId);
      const roomSnap = await tx.get(rRef);

      if (!roomSnap.exists) {
        throw new NotFoundException('Room not found');
      }

      const current = roomSnap.data() as Room;
      if (current.creatorId !== uid) {
        throw new ForbiddenException('Only creator can restart');
      }
      if (current.status !== 'finished') {
        throw new BadRequestException('Game not finished');
      }

      return this.startNewRoundInTx(tx, rRef, roomId, uid, current, length);
    });

    return this.sanitizeRoom(room);
  }

  // === Timeout (Idempotent) ===

  async handleTimeout(uid: string, roomId: string): Promise<Room> {
    const room = await this.firestore.runTransaction(async (tx) => {
      const rRef = this.roomRef(roomId);
      const roomSnap = await tx.get(rRef);

      if (!roomSnap.exists) {
        throw new NotFoundException('Room not found');
      }

      const current = roomSnap.data() as Room;
      if (!current.players.some((p) => p.uid === uid)) {
        throw new ForbiddenException('Not a member of this room');
      }

      if (current.status !== 'playing' || !current.gameState) {
        return current;
      }

      const now = Date.now();
      if (now < current.gameState.turnExpiresAt) {
        // Idempotent no-op: turn has not expired yet
        return current;
      }

      const turnOrder = current.gameState.turnOrder;
      if (turnOrder.length === 0) {
        return current;
      }

      const currentIdx = turnOrder.indexOf(current.gameState.currentTurnPlayerId);
      const nextTurnPlayerId = turnOrder[(currentIdx + 1) % turnOrder.length];

      const updatedRoom: Room = {
        ...current,
        gameState: {
          ...current.gameState,
          currentTurnPlayerId: nextTurnPlayerId,
          turnStartedAt: now,
          turnExpiresAt: now + TURN_DURATION_MS,
        },
        updatedAt: now,
      };

      tx.set(rRef, updatedRoom);
      return updatedRoom;
    });

    return this.sanitizeRoom(room);
  }

  // === Heartbeat & Stale Pruning ===

  async heartbeat(
    uid: string,
    roomId: string,
  ): Promise<{ room: Room | null; deleted: boolean }> {
    return this.firestore.runTransaction(async (tx) => {
      const rRef = this.roomRef(roomId);
      const roomSnap = await tx.get(rRef);

      if (!roomSnap.exists) {
        return { room: null, deleted: true };
      }

      const current = roomSnap.data() as Room;
      if (!current.players.some((p) => p.uid === uid)) {
        throw new ForbiddenException('Not a member of this room');
      }

      const now = Date.now();
      const playersWithUpdatedSelf = current.players.map((p) =>
        p.uid === uid ? { ...p, lastSeen: now } : p,
      );

      // Check if creator is stale (> 2 min)
      const creator = playersWithUpdatedSelf.find(
        (p) => p.uid === current.creatorId,
      );
      const creatorLastSeen = creator?.lastSeen ?? current.updatedAt;
      if (!creator || now - creatorLastSeen > STALE_PLAYER_MS) {
        const playerRefs = playersWithUpdatedSelf.map((p) =>
          this.playerRef(p.uid),
        );
        const playerSnaps = await Promise.all(
          playerRefs.map((ref) => tx.get(ref)),
        );

        tx.delete(rRef);
        tx.delete(this.secretRef(roomId));
        for (let i = 0; i < playerSnaps.length; i++) {
          if (
            playerSnaps[i].exists &&
            playerSnaps[i].data()?.['currentRoomId'] === roomId
          ) {
            tx.update(playerRefs[i], { currentRoomId: null });
          }
        }
        return { room: null, deleted: true };
      }

      // Check for stale non-creator players (> 2 min)
      const stalePlayers = playersWithUpdatedSelf.filter(
        (p) =>
          p.uid !== current.creatorId &&
          now - (p.lastSeen ?? current.updatedAt) > STALE_PLAYER_MS,
      );

      const staleRefs = stalePlayers.map((p) => this.playerRef(p.uid));
      const staleSnaps =
        staleRefs.length > 0
          ? await Promise.all(staleRefs.map((ref) => tx.get(ref)))
          : [];

      const staleIds = new Set(stalePlayers.map((p) => p.uid));

      for (let i = 0; i < staleSnaps.length; i++) {
        if (
          staleSnaps[i].exists &&
          staleSnaps[i].data()?.['currentRoomId'] === roomId
        ) {
          tx.update(staleRefs[i], { currentRoomId: null });
        }
      }

      const updatedRoom = this.removePlayersFromRoom(
        { ...current, players: playersWithUpdatedSelf },
        staleIds,
        now,
      );

      tx.set(rRef, updatedRoom);
      return { room: this.sanitizeRoom(updatedRoom), deleted: false };
    });
  }
}
