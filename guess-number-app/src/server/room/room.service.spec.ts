import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  RoomService,
  TURN_DURATION_MS,
  STALE_PLAYER_MS,
} from './room.service';
import { FirestoreService } from '../firestore/firestore.service';
import { GameService } from '../game/game.service';

class InMemoryFirestore {
  store = new Map<string, Record<string, any>>();

  private makeDocRef(path: string) {
    const store = this.store;
    const makeDocRef = this.makeDocRef.bind(this);
    return {
      path,
      id: path.split('/').pop()!,
      collection(subName: string) {
        return {
          doc(subId: string) {
            return makeDocRef(`${path}/${subName}/${subId}`);
          },
        };
      },
      async get() {
        const data = store.get(path);
        return {
          exists: data !== undefined,
          id: path.split('/').pop()!,
          data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined),
        };
      },
      async set(data: Record<string, any>, opts?: { merge?: boolean }) {
        if (opts?.merge && store.has(path)) {
          store.set(path, {
            ...store.get(path),
            ...JSON.parse(JSON.stringify(data)),
          });
        } else {
          store.set(path, JSON.parse(JSON.stringify(data)));
        }
      },
      async update(data: Record<string, any>) {
        if (!store.has(path)) {
          throw new Error(`Document ${path} does not exist`);
        }
        store.set(path, {
          ...store.get(path),
          ...JSON.parse(JSON.stringify(data)),
        });
      },
      async delete() {
        store.delete(path);
      },
    };
  }

  collection(name: string) {
    return {
      doc: (id: string) => this.makeDocRef(`${name}/${id}`),
    };
  }

  doc(path: string) {
    return this.makeDocRef(path);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    // Track read-before-write to catch Firestore transaction ordering bugs in unit tests
    let wrote = false;
    const writes: Array<() => void> = [];
    const store = this.store;

    const tx = {
      get: async (ref: any) => {
        if (wrote) {
          throw new Error(
            'Firestore transactions require all reads to be executed before all writes',
          );
        }
        return ref.get();
      },
      set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
        wrote = true;
        writes.push(() => {
          if (opts?.merge && store.has(ref.path)) {
            store.set(ref.path, {
              ...store.get(ref.path),
              ...JSON.parse(JSON.stringify(data)),
            });
          } else {
            store.set(ref.path, JSON.parse(JSON.stringify(data)));
          }
        });
      },
      update: (ref: any, data: Record<string, any>) => {
        wrote = true;
        writes.push(() => {
          if (!store.has(ref.path)) {
            throw new Error(`Document ${ref.path} does not exist`);
          }
          store.set(ref.path, {
            ...store.get(ref.path),
            ...JSON.parse(JSON.stringify(data)),
          });
        });
      },
      delete: (ref: any) => {
        wrote = true;
        writes.push(() => {
          store.delete(ref.path);
        });
      },
    };

    const result = await fn(tx);
    for (const apply of writes) {
      apply();
    }
    return result;
  }
}

describe('RoomService', () => {
  let db: InMemoryFirestore;
  let roomService: RoomService;
  let gameService: GameService;

  beforeEach(() => {
    db = new InMemoryFirestore();
    gameService = new GameService();

    roomService = new RoomService(
      db as unknown as FirestoreService,
      gameService,
    );

    // Seed player documents
    for (const [uid, displayName] of [
      ['u1', 'Alice'],
      ['u2', 'Bob'],
      ['u3', 'Charlie'],
      ['u4', 'Diana'],
    ]) {
      db.store.set(`players/${uid}`, {
        uid,
        displayName,
        totalWins: 0,
        roomWins: 0,
        joinLeaderboard: true,
        stats: {},
        currentRoomId: null,
      });
    }
  });

  describe('createRoom & joinRoom', () => {
    it('creates a room using fresh displayName from Firestore and tracks currentRoomId', async () => {
      const room = await roomService.createRoom('u1', 'StaleJwtName', 'Fun Room');

      expect(room.name).toBe('Fun Room');
      expect(room.creatorId).toBe('u1');
      expect(room.creatorName).toBe('Alice');
      expect(room.status).toBe('waiting');
      expect(room.players).toHaveLength(1);
      expect(room.players[0].displayName).toBe('Alice');
      expect(room.players[0].lastSeen).toBeGreaterThan(0);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe(room.id);
    });

    it('allows up to 3 players and rejects a 4th player', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Trio');
      const r2 = await roomService.joinRoom('u2', 'Bob', room.id);
      expect(r2.players).toHaveLength(2);

      const r3 = await roomService.joinRoom('u3', 'Charlie', room.id);
      expect(r3.players).toHaveLength(3);

      await expect(
        roomService.joinRoom('u4', 'Diana', room.id),
      ).rejects.toThrow(BadRequestException);
    });

    it('leaves previous room when creating a new room', async () => {
      const first = await roomService.createRoom('u1', 'Alice', 'First');
      const second = await roomService.createRoom('u1', 'Alice', 'Second');

      expect(db.store.has(`rooms/${first.id}`)).toBe(false);
      expect(db.store.has(`rooms/${second.id}`)).toBe(true);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe(second.id);
    });

    it('rejects joining a room with a stale creator and cleans it up', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Abandoned');
      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['players'][0].lastSeen = Date.now() - STALE_PLAYER_MS - 10_000;

      await expect(
        roomService.joinRoom('u2', 'Bob', room.id),
      ).rejects.toThrow(NotFoundException);

      expect(db.store.has(`rooms/${room.id}`)).toBe(false);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBeNull();
    });

    // P0-1: Failing join must NEVER evict caller or delete their prior room
    it('leaves prior room untouched when joining a missing, full, in-progress, or stale target room fails', async () => {
      // u1 hosts Room A with u2 inside
      const roomA = await roomService.createRoom('u1', 'Alice', 'Room A');
      await roomService.joinRoom('u2', 'Bob', roomA.id);

      // 1) Target does not exist (404)
      await expect(
        roomService.joinRoom('u1', 'Alice', 'nonexistent-room'),
      ).rejects.toThrow(NotFoundException);
      expect(db.store.has(`rooms/${roomA.id}`)).toBe(true);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe(roomA.id);
      expect(db.store.get('players/u2')?.['currentRoomId']).toBe(roomA.id);

      // 2) Target is in progress (400)
      const roomPlaying = await roomService.createRoom('u3', 'Charlie', 'Playing Room');
      await roomService.startGame('u3', roomPlaying.id, 4);
      await expect(
        roomService.joinRoom('u1', 'Alice', roomPlaying.id),
      ).rejects.toThrow(BadRequestException);
      expect(db.store.has(`rooms/${roomA.id}`)).toBe(true);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe(roomA.id);
      expect(db.store.get('players/u2')?.['currentRoomId']).toBe(roomA.id);

      // 3) Target is stale/expired (404) -> cleans up stale target but keeps Room A intact
      const roomStale = await roomService.createRoom('u4', 'Diana', 'Stale Room');
      db.store.get(`rooms/${roomStale.id}`)!['players'][0].lastSeen =
        Date.now() - STALE_PLAYER_MS - 10_000;
      await expect(
        roomService.joinRoom('u1', 'Alice', roomStale.id),
      ).rejects.toThrow(NotFoundException);
      expect(db.store.has(`rooms/${roomStale.id}`)).toBe(false);
      expect(db.store.has(`rooms/${roomA.id}`)).toBe(true);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe(roomA.id);
      expect(db.store.get('players/u2')?.['currentRoomId']).toBe(roomA.id);

      // 4) Target is full (400)
      db.store.set('players/u5', {
        uid: 'u5',
        displayName: 'Eve',
        totalWins: 0,
        roomWins: 0,
        joinLeaderboard: true,
        stats: {},
        currentRoomId: null,
      });
      db.store.set('players/u6', {
        uid: 'u6',
        displayName: 'Frank',
        totalWins: 0,
        roomWins: 0,
        joinLeaderboard: true,
        stats: {},
        currentRoomId: null,
      });
      const roomFull = await roomService.createRoom('u4', 'Diana', 'Full Room');
      await roomService.joinRoom('u5', 'Eve', roomFull.id);
      await roomService.joinRoom('u6', 'Frank', roomFull.id);
      await expect(
        roomService.joinRoom('u1', 'Alice', roomFull.id),
      ).rejects.toThrow(BadRequestException);
      expect(db.store.has(`rooms/${roomA.id}`)).toBe(true);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe(roomA.id);
      expect(db.store.get('players/u2')?.['currentRoomId']).toBe(roomA.id);
    });

    it('atomically leaves prior hosted room (cleaning up secret & co-members) when joining a valid target room', async () => {
      const roomA = await roomService.createRoom('u1', 'Alice', 'Room A');
      await roomService.joinRoom('u2', 'Bob', roomA.id);
      await roomService.startGame('u1', roomA.id, 4);

      const roomB = await roomService.createRoom('u3', 'Charlie', 'Room B');
      const joined = await roomService.joinRoom('u1', 'Alice', roomB.id);

      expect(joined.id).toBe(roomB.id);
      expect(joined.players.map((p) => p.uid)).toEqual(['u3', 'u1']);
      expect(db.store.has(`rooms/${roomA.id}`)).toBe(false);
      expect(db.store.has(`rooms/${roomA.id}/private/secret`)).toBe(false);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe(roomB.id);
      expect(db.store.get('players/u2')?.['currentRoomId']).toBeNull();
    });

    it('atomically leaves prior non-hosted room (advancing turn) when joining a valid target room', async () => {
      const roomA = await roomService.createRoom('u1', 'Alice', 'Room A');
      await roomService.joinRoom('u2', 'Bob', roomA.id);
      await roomService.startGame('u1', roomA.id, 4);
      const storedA = db.store.get(`rooms/${roomA.id}`)!;
      storedA['gameState'].turnOrder = ['u2', 'u1'];
      storedA['gameState'].currentTurnPlayerId = 'u2';

      const roomB = await roomService.createRoom('u3', 'Charlie', 'Room B');
      const joined = await roomService.joinRoom('u2', 'Bob', roomB.id);

      expect(joined.id).toBe(roomB.id);
      expect(db.store.get('players/u2')?.['currentRoomId']).toBe(roomB.id);
      const updatedA = db.store.get(`rooms/${roomA.id}`)!;
      expect(updatedA['players'].map((p: any) => p.uid)).toEqual(['u1']);
      expect(updatedA['gameState'].currentTurnPlayerId).toBe('u1');
    });

    // P0-2: Non-string room name validation
    it('rejects non-string room names with BadRequestException instead of TypeError', async () => {
      for (const badName of [123, {}, [], null, undefined]) {
        await expect(
          roomService.createRoom('u1', 'Alice', badName as any),
        ).rejects.toThrow(BadRequestException);
      }
    });

    // P0-3: Deleted / non-existent player rejected without creating skeleton doc
    it('rejects createRoom and joinRoom with UnauthorizedException for deleted/missing players without creating skeleton docs', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Valid Room');

      await expect(
        roomService.createRoom('deleted-uid', 'Ghost', 'Ghost Room'),
      ).rejects.toThrow(UnauthorizedException);
      expect(db.store.has('players/deleted-uid')).toBe(false);

      await expect(
        roomService.joinRoom('deleted-uid', 'Ghost', room.id),
      ).rejects.toThrow(UnauthorizedException);
      expect(db.store.has('players/deleted-uid')).toBe(false);
      expect(db.store.get(`rooms/${room.id}`)!['players']).toHaveLength(1);
    });
  });

  describe('secret isolation & gameplay', () => {
    it('stores targetNumber ONLY in rooms/{id}/private/secret and never in public room doc', async () => {
      jest.spyOn(gameService, 'generateNumber').mockReturnValue('4279');

      const room = await roomService.createRoom('u1', 'Alice', 'Secret Room');
      await roomService.joinRoom('u2', 'Bob', room.id);

      const started = await roomService.startGame('u1', room.id, 4);

      expect(started.status).toBe('playing');
      expect((started.gameState as any)?.targetNumber).toBeUndefined();
      expect(started.gameState!.turnExpiresAt).toBe(
        started.gameState!.turnStartedAt + TURN_DURATION_MS,
      );

      const publicDoc = db.store.get(`rooms/${room.id}`)!;
      expect(publicDoc['gameState']['targetNumber']).toBeUndefined();

      const secretDoc = db.store.get(`rooms/${room.id}/private/secret`)!;
      expect(secretDoc).toEqual({ targetNumber: '4279' });
    });

    it('evaluates guesses, advances turn, records win, and deletes secret on win', async () => {
      jest.spyOn(gameService, 'generateNumber').mockReturnValue('1234');

      const room = await roomService.createRoom('u1', 'Alice', 'Play Room');
      await roomService.joinRoom('u2', 'Bob', room.id);
      const started = await roomService.startGame('u1', room.id, 4);

      const firstPlayer = started.gameState!.currentTurnPlayerId;
      const secondPlayer = firstPlayer === 'u1' ? 'u2' : 'u1';

      // Wrong player's turn -> Forbidden
      await expect(
        roomService.makeGuess(secondPlayer, room.id, '1200'),
      ).rejects.toThrow(ForbiddenException);

      // Non-winning guess by first player
      const g1 = await roomService.makeGuess(firstPlayer, room.id, '1299');
      expect(g1.isWin).toBe(false);
      expect(g1.room.status).toBe('playing');
      expect(g1.room.gameState!.currentTurnPlayerId).toBe(secondPlayer);
      expect(g1.room.gameState!.history).toHaveLength(1);
      expect(g1.room.gameState!.history[0].greenLights).toBe(2);
      expect(db.store.get(`players/${firstPlayer}`)?.['totalWins']).toBe(0);
      expect(db.store.get(`players/${firstPlayer}`)?.['roomWins']).toBe(0);

      // Winning guess by second player (updates player stats atomically in same transaction)
      const g2 = await roomService.makeGuess(secondPlayer, room.id, '1234');
      expect(g2.isWin).toBe(true);
      expect(g2.room.status).toBe('finished');
      expect(g2.room.gameState!.winnerId).toBe(secondPlayer);
      expect(db.store.has(`rooms/${room.id}/private/secret`)).toBe(false);
      const winnerDoc = db.store.get(`players/${secondPlayer}`)!;
      expect(winnerDoc['totalWins']).toBe(1);
      expect(winnerDoc['roomWins']).toBe(1);
      expect(winnerDoc['stats'][4]).toEqual({ wins: 1, totalGuesses: 1 });
    });

    it('accumulates existing stats across solo + room wins atomically in makeGuess', async () => {
      jest.spyOn(gameService, 'generateNumber').mockReturnValue('5678');

      db.store.set('players/u1', {
        uid: 'u1',
        displayName: 'Alice',
        totalWins: 3,
        roomWins: 1,
        joinLeaderboard: true,
        stats: {
          3: { wins: 2, totalGuesses: 9 },
          4: { wins: 1, totalGuesses: 5 },
          5: { wins: 0, totalGuesses: 0 },
        },
        currentRoomId: null,
      });

      const room = await roomService.createRoom('u1', 'Alice', 'Accum Room');
      await roomService.startGame('u1', room.id, 4);
      await roomService.makeGuess('u1', room.id, '5600');
      const win = await roomService.makeGuess('u1', room.id, '5678');

      expect(win.isWin).toBe(true);
      const winnerDoc = db.store.get('players/u1')!;
      expect(winnerDoc['totalWins']).toBe(4);
      expect(winnerDoc['roomWins']).toBe(2);
      expect(winnerDoc['stats'][4]).toEqual({ wins: 2, totalGuesses: 7 });
      expect(winnerDoc['stats'][3]).toEqual({ wins: 2, totalGuesses: 9 });
    });

    it('does not update winner stats in makeGuess when joinLeaderboard is false', async () => {
      jest.spyOn(gameService, 'generateNumber').mockReturnValue('1234');

      db.store.set('players/u1', {
        uid: 'u1',
        displayName: 'Alice',
        totalWins: 0,
        roomWins: 0,
        joinLeaderboard: false,
        stats: {
          3: { wins: 0, totalGuesses: 0 },
          4: { wins: 0, totalGuesses: 0 },
          5: { wins: 0, totalGuesses: 0 },
        },
        currentRoomId: null,
      });

      const room = await roomService.createRoom('u1', 'Alice', 'OptOut Room');
      await roomService.startGame('u1', room.id, 4);
      const win = await roomService.makeGuess('u1', room.id, '1234');

      expect(win.isWin).toBe(true);
      expect(win.room.status).toBe('finished');
      expect(db.store.has(`rooms/${room.id}/private/secret`)).toBe(false);
      const winnerDoc = db.store.get('players/u1')!;
      expect(winnerDoc['totalWins']).toBe(0);
      expect(winnerDoc['roomWins']).toBe(0);
      expect(winnerDoc['stats'][4]).toEqual({ wins: 0, totalGuesses: 0 });
    });

    it('restarts a finished game with a new secret', async () => {
      jest
        .spyOn(gameService, 'generateNumber')
        .mockReturnValueOnce('123')
        .mockReturnValueOnce('987');

      const room = await roomService.createRoom('u1', 'Alice', 'Replay');
      await roomService.startGame('u1', room.id, 3);
      await roomService.makeGuess('u1', room.id, '123');

      const restarted = await roomService.restartGame('u1', room.id, 3);
      expect(restarted.status).toBe('playing');
      expect(restarted.gameState!.history).toEqual([]);
      expect(restarted.gameState!.winnerId).toBeUndefined();
      expect(db.store.get(`rooms/${room.id}/private/secret`)).toEqual({
        targetNumber: '987',
      });
    });

    it('prunes stale non-creator players in startGame before shuffling turnOrder and clears their currentRoomId', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Start Prune');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.joinRoom('u3', 'Charlie', room.id);

      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['players'].find((p: any) => p.uid === 'u2').lastSeen =
        Date.now() - STALE_PLAYER_MS - 5000;
      // u3 is also stale, but already moved to another room so their currentRoomId must NOT be cleared
      stored['players'].find((p: any) => p.uid === 'u3').lastSeen =
        Date.now() - STALE_PLAYER_MS - 5000;
      db.store.get('players/u3')!['currentRoomId'] = 'other-room';

      const started = await roomService.startGame('u1', room.id, 4);

      expect(started.players.map((p) => p.uid)).toEqual(['u1']);
      expect(started.gameState!.turnOrder).toEqual(['u1']);
      expect(started.gameState!.currentTurnPlayerId).toBe('u1');
      expect(db.store.get('players/u2')?.['currentRoomId']).toBeNull();
      expect(db.store.get('players/u3')?.['currentRoomId']).toBe('other-room');
    });

    it('prunes stale non-creator players in restartGame before shuffling turnOrder and clears their currentRoomId', async () => {
      jest
        .spyOn(gameService, 'generateNumber')
        .mockReturnValueOnce('123')
        .mockReturnValueOnce('456');

      const room = await roomService.createRoom('u1', 'Alice', 'Restart Prune');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 3);

      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['gameState'].turnOrder = ['u1', 'u2'];
      stored['gameState'].currentTurnPlayerId = 'u1';
      await roomService.makeGuess('u1', room.id, '123');

      const finished = db.store.get(`rooms/${room.id}`)!;
      finished['players'].find((p: any) => p.uid === 'u2').lastSeen =
        Date.now() - STALE_PLAYER_MS - 5000;

      const restarted = await roomService.restartGame('u1', room.id, 3);

      expect(restarted.players.map((p) => p.uid)).toEqual(['u1']);
      expect(restarted.gameState!.turnOrder).toEqual(['u1']);
      expect(restarted.gameState!.currentTurnPlayerId).toBe('u1');
      expect(db.store.get('players/u2')?.['currentRoomId']).toBeNull();
    });
  });

  describe('leaveRoom', () => {
    it('deletes room, secret, and clears currentRoomId for all players when host leaves', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Host Leave');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 4);

      const res = await roomService.leaveRoom('u1', room.id);

      expect(res.deleted).toBe(true);
      expect(db.store.has(`rooms/${room.id}`)).toBe(false);
      expect(db.store.has(`rooms/${room.id}/private/secret`)).toBe(false);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBeNull();
      expect(db.store.get('players/u2')?.['currentRoomId']).toBeNull();
    });

    it('does not overwrite creator currentRoomId in leaveRoom if creator already moved to another room', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Old Host Room');
      db.store.get('players/u1')!['currentRoomId'] = 'newer-room-id';

      const res = await roomService.leaveRoom('u1', room.id);

      expect(res.deleted).toBe(true);
      expect(db.store.has(`rooms/${room.id}`)).toBe(false);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBe('newer-room-id');
    });

    it('advances turn when non-host current-turn player leaves', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Guest Leave');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 4);

      // Force u2 to be current turn
      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['gameState'].turnOrder = ['u2', 'u1'];
      stored['gameState'].currentTurnPlayerId = 'u2';

      const res = await roomService.leaveRoom('u2', room.id);
      expect(res.deleted).toBe(false);
      expect(res.room!.players).toHaveLength(1);
      expect(res.room!.gameState!.currentTurnPlayerId).toBe('u1');
      expect(db.store.get('players/u2')?.['currentRoomId']).toBeNull();
    });

    it('does not mutate turn timestamps or currentTurnPlayerId when leaving a finished room', async () => {
      jest.spyOn(gameService, 'generateNumber').mockReturnValue('1234');
      const room = await roomService.createRoom('u1', 'Alice', 'Finished Room');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 4);

      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['gameState'].turnOrder = ['u2', 'u1'];
      stored['gameState'].currentTurnPlayerId = 'u2';
      await roomService.makeGuess('u2', room.id, '1234');

      const beforeLeave = db.store.get(`rooms/${room.id}`)!;
      const origTurnStartedAt = beforeLeave['gameState'].turnStartedAt;
      const origTurnExpiresAt = beforeLeave['gameState'].turnExpiresAt;

      const res = await roomService.leaveRoom('u2', room.id);

      expect(res.room!.status).toBe('finished');
      expect(res.room!.gameState!.turnOrder).toEqual(['u1']);
      expect(res.room!.gameState!.currentTurnPlayerId).toBe('u2');
      expect(res.room!.gameState!.turnStartedAt).toBe(origTurnStartedAt);
      expect(res.room!.gameState!.turnExpiresAt).toBe(origTurnExpiresAt);
    });
  });

  describe('handleTimeout (idempotent)', () => {
    it('is a no-op before turnExpiresAt and advances once after expiration', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Timeout Room');
      await roomService.joinRoom('u2', 'Bob', room.id);
      const started = await roomService.startGame('u1', room.id, 4);

      const initialTurn = started.gameState!.currentTurnPlayerId;
      const otherPlayer = initialTurn === 'u1' ? 'u2' : 'u1';

      // Before expiry -> no-op
      const before = await roomService.handleTimeout('u1', room.id);
      expect(before.gameState!.currentTurnPlayerId).toBe(initialTurn);

      // Expire the turn
      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['gameState'].turnExpiresAt = Date.now() - 1000;

      // First timeout call advances turn
      const after1 = await roomService.handleTimeout('u2', room.id);
      expect(after1.gameState!.currentTurnPlayerId).toBe(otherPlayer);
      expect(after1.gameState!.turnExpiresAt).toBeGreaterThan(Date.now());

      // Second immediate call is idempotent no-op (does NOT double-skip back to initialTurn)
      const after2 = await roomService.handleTimeout('u1', room.id);
      expect(after2.gameState!.currentTurnPlayerId).toBe(otherPlayer);
    });
  });

  describe('heartbeat & stale pruning', () => {
    it('prunes stale non-creator player and advances turn if needed', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'HB Room');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 4);

      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['gameState'].turnOrder = ['u2', 'u1'];
      stored['gameState'].currentTurnPlayerId = 'u2';
      stored['players'].find((p: any) => p.uid === 'u2').lastSeen =
        Date.now() - STALE_PLAYER_MS - 5000;

      const res = await roomService.heartbeat('u1', room.id);

      expect(res.deleted).toBe(false);
      expect(res.room!.players.map((p) => p.uid)).toEqual(['u1']);
      expect(res.room!.gameState!.currentTurnPlayerId).toBe('u1');
      expect(db.store.get('players/u2')?.['currentRoomId']).toBeNull();
    });

    it('walks forward cyclically when pruning multiple players across arbitrary player counts', async () => {
      const room = await roomService.createRoom('u1', 'Alice', '4P Walk');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 4);

      const now = Date.now();
      const staleTs = now - STALE_PLAYER_MS - 5000;
      // Simulate 4-player turnOrder ['u2', 'u1', 'u3', 'u4'] where u2 (non-creator) and u3 (current turn) are stale
      // Walking forward from u3 (idx 2) -> u4 (idx 3) is next active player (old modulo formula would pick idx 2 % 2 = 0 -> u1!)
      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['players'] = [
        { uid: 'u1', displayName: 'Alice', lastSeen: now },
        { uid: 'u2', displayName: 'Bob', lastSeen: staleTs },
        { uid: 'u3', displayName: 'Charlie', lastSeen: staleTs },
        { uid: 'u4', displayName: 'Diana', lastSeen: now },
      ];
      stored['gameState'].turnOrder = ['u2', 'u1', 'u3', 'u4'];
      stored['gameState'].currentTurnPlayerId = 'u3';

      const res = await roomService.heartbeat('u1', room.id);

      expect(res.deleted).toBe(false);
      expect(res.room!.gameState!.turnOrder).toEqual(['u1', 'u4']);
      expect(res.room!.gameState!.currentTurnPlayerId).toBe('u4');
    });

    it('does not mutate turn timestamps when pruning a stale player from a finished room', async () => {
      jest.spyOn(gameService, 'generateNumber').mockReturnValue('1234');
      const room = await roomService.createRoom('u1', 'Alice', 'Finished Prune');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 4);

      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['gameState'].turnOrder = ['u2', 'u1'];
      stored['gameState'].currentTurnPlayerId = 'u2';
      await roomService.makeGuess('u2', room.id, '1234');

      const finished = db.store.get(`rooms/${room.id}`)!;
      const origTurnStartedAt = finished['gameState'].turnStartedAt;
      const origTurnExpiresAt = finished['gameState'].turnExpiresAt;
      finished['players'].find((p: any) => p.uid === 'u2').lastSeen =
        Date.now() - STALE_PLAYER_MS - 5000;

      const res = await roomService.heartbeat('u1', room.id);

      expect(res.deleted).toBe(false);
      expect(res.room!.status).toBe('finished');
      expect(res.room!.players.map((p) => p.uid)).toEqual(['u1']);
      expect(res.room!.gameState!.turnStartedAt).toBe(origTurnStartedAt);
      expect(res.room!.gameState!.turnExpiresAt).toBe(origTurnExpiresAt);
    });

    it('deletes room when creator is stale', async () => {
      const room = await roomService.createRoom('u1', 'Alice', 'Stale Host');
      await roomService.joinRoom('u2', 'Bob', room.id);
      await roomService.startGame('u1', room.id, 4);

      const stored = db.store.get(`rooms/${room.id}`)!;
      stored['players'].find((p: any) => p.uid === 'u1').lastSeen =
        Date.now() - STALE_PLAYER_MS - 5000;

      const res = await roomService.heartbeat('u2', room.id);

      expect(res.deleted).toBe(true);
      expect(res.room).toBeNull();
      expect(db.store.has(`rooms/${room.id}`)).toBe(false);
      expect(db.store.has(`rooms/${room.id}/private/secret`)).toBe(false);
      expect(db.store.get('players/u1')?.['currentRoomId']).toBeNull();
      expect(db.store.get('players/u2')?.['currentRoomId']).toBeNull();
    });
  });
});
