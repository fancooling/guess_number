import {
  Injectable,
  inject,
  signal,
  computed,
  OnDestroy,
  NgZone,
  effect,
  untracked,
} from '@angular/core';
import { HttpClient, HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import {
  collection,
  doc,
  limit,
  query,
  where,
  onSnapshot,
  Unsubscribe,
} from 'firebase/firestore';
import { db } from '../firebase.config';
import { AuthService } from './auth.service';
import { AnalyticsService } from './analytics.service';
import { Room } from '../../common/types/room';

const STALE_MS = 120_000;
const LOBBY_STALE_REFRESH_MS = 15_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const TURN_TIMER_INTERVAL_MS = 500;
const DEFAULT_TURN_SECONDS = 60;

interface HeartbeatResponse {
  ok: boolean;
  deleted: boolean;
  room?: Room;
}

@Injectable({
  providedIn: 'root',
})
export class RoomService implements OnDestroy {
  private http = inject(HttpClient);
  private auth = inject(AuthService);
  private analytics = inject(AnalyticsService);
  private ngZone = inject(NgZone);

  private _availableRooms = signal<Room[]>([]);
  private _currentRoom = signal<Room | null>(null);
  private _turnTimeRemaining = signal<number>(DEFAULT_TURN_SECONDS);
  private _notification = signal<string | null>(null);

  availableRooms = this._availableRooms.asReadonly();
  currentRoom = this._currentRoom.asReadonly();
  turnTimeRemaining = this._turnTimeRemaining.asReadonly();
  notification = this._notification.asReadonly();

  isInRoom = computed(() => this._currentRoom() !== null);
  isRoomCreator = computed(() => {
    const room = this._currentRoom();
    const uid = this.auth.getUserId();
    return room !== null && uid !== null && room.creatorId === uid;
  });
  isMyTurn = computed(() => {
    const room = this._currentRoom();
    const uid = this.auth.getUserId();
    return (
      room?.status === 'playing' && room.gameState?.currentTurnPlayerId === uid
    );
  });

  private lobbyUnsub: Unsubscribe | null = null;
  private lobbyStaleInterval: ReturnType<typeof setInterval> | null = null;
  private rawLobbyRooms: Room[] = [];

  private roomUnsub: Unsubscribe | null = null;
  private activeRoomId: string | null = null;
  private timerInterval: ReturnType<typeof setInterval> | null = null;
  private activeTimerTurnKey: string | null = null;
  private timeoutInFlight = false;
  private nextTimeoutAttemptAt = 0;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;

  private lastToken: string | null = null;
  private leavingSelf = false;
  private unloadSent = false;

  constructor() {
    effect(() => {
      const state = this.auth.authState();
      const firebaseReady = this.auth.firebaseAuthReady();
      const token = this.auth.token();
      const inRoom = this.isInRoom();

      if (state === 'authenticated') {
        if (token) {
          this.lastToken = token;
        }
        if (firebaseReady && !inRoom) {
          this.subscribeToLobby();
        } else {
          this.unsubscribeFromLobby();
          if (firebaseReady && inRoom && this.activeRoomId && !this.roomUnsub) {
            this.subscribeToRoom(this.activeRoomId);
          }
        }
      } else {
        this.unsubscribeFromLobby();
        const activeRoom = untracked(() => this._currentRoom());
        if (activeRoom) {
          const capturedToken = this.lastToken;
          void this.leaveRoom(capturedToken);
        }
        this.lastToken = null;
      }
    });

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', this.handleUnload);
      window.addEventListener('beforeunload', this.handleUnload);
    }
  }

  // === Public Actions ===

  async createRoom(name: string): Promise<void> {
    const token = this.auth.getToken();
    if (!token) {
      this._notification.set('Please sign in to create a room.');
      return;
    }

    try {
      const room = await firstValueFrom(
        this.http.post<Room>(
          '/api/rooms',
          { name },
          { headers: this.buildHeaders(token) },
        ),
      );
      this.enterRoom(room);
    } catch (err) {
      console.error('Error creating room:', err);
      this._notification.set(
        this.extractErrorMessage(err, 'Failed to create room.'),
      );
    }
  }

  async joinRoom(roomId: string): Promise<void> {
    const token = this.auth.getToken();
    if (!token) {
      this._notification.set('Please sign in to join a room.');
      return;
    }

    try {
      const room = await firstValueFrom(
        this.http.post<Room>(
          `/api/rooms/${encodeURIComponent(roomId)}/join`,
          {},
          { headers: this.buildHeaders(token) },
        ),
      );
      this.enterRoom(room);
    } catch (err) {
      console.error('Error joining room:', err);
      this._notification.set(
        this.extractErrorMessage(err, 'Failed to join room.'),
      );
    }
  }

  async leaveRoom(tokenOverride?: string | null): Promise<void> {
    const room = this._currentRoom();
    if (!room) return;

    const roomId = room.id;
    const token = tokenOverride ?? this.auth.getToken() ?? this.lastToken;

    this.leavingSelf = true;
    this.cleanupActiveRoom();

    try {
      if (token) {
        await firstValueFrom(
          this.http.post(
            `/api/rooms/${encodeURIComponent(roomId)}/leave`,
            {},
            { headers: this.buildHeaders(token) },
          ),
        );
      }
    } catch (err) {
      if (
        !(err instanceof HttpErrorResponse) ||
        (err.status !== 401 && err.status !== 404)
      ) {
        console.error('Error leaving room:', err);
      }
    } finally {
      this.leavingSelf = false;
    }
  }

  async startGame(length: number): Promise<void> {
    const room = this._currentRoom();
    const token = this.auth.getToken();
    if (!room || !token) return;

    const playerCount = room.players.length;
    try {
      const updated = await firstValueFrom(
        this.http.post<Room>(
          `/api/rooms/${encodeURIComponent(room.id)}/start`,
          { length },
          { headers: this.buildHeaders(token) },
        ),
      );
      this.analytics.event('start_room_game', {
        digits: length,
        players: playerCount,
      });
      this.applyRoomState(updated);
    } catch (err) {
      console.error('Error starting game:', err);
      this._notification.set(
        this.extractErrorMessage(err, 'Failed to start game.'),
      );
    }
  }

  async makeRoomGuess(guess: string): Promise<void> {
    const room = this._currentRoom();
    const token = this.auth.getToken();
    if (!room || !token) return;

    try {
      const updated = await firstValueFrom(
        this.http.post<Room>(
          `/api/rooms/${encodeURIComponent(room.id)}/guess`,
          { guess },
          { headers: this.buildHeaders(token) },
        ),
      );
      this.analytics.event('room_guess');
      this.applyRoomState(updated);
    } catch (err) {
      console.error('Error submitting guess:', err);
      this._notification.set(
        this.extractErrorMessage(err, 'Failed to submit guess.'),
      );
    }
  }

  async restartGame(length: number): Promise<void> {
    const room = this._currentRoom();
    const token = this.auth.getToken();
    if (!room || !token) return;

    const playerCount = room.players.length;
    try {
      const updated = await firstValueFrom(
        this.http.post<Room>(
          `/api/rooms/${encodeURIComponent(room.id)}/restart`,
          { length },
          { headers: this.buildHeaders(token) },
        ),
      );
      this.analytics.event('start_room_game', {
        digits: length,
        players: playerCount,
      });
      this.applyRoomState(updated);
    } catch (err) {
      console.error('Error restarting game:', err);
      this._notification.set(
        this.extractErrorMessage(err, 'Failed to restart game.'),
      );
    }
  }

  dismissNotification(): void {
    this._notification.set(null);
  }

  ngOnDestroy(): void {
    this.unsubscribeFromLobby();
    this.cleanupActiveRoom();
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', this.handleUnload);
      window.removeEventListener('beforeunload', this.handleUnload);
    }
  }

  // === Lobby Listener ===

  private subscribeToLobby(): void {
    if (this.lobbyUnsub) return;

    const q = query(
      collection(db, 'rooms'),
      where('status', '==', 'waiting'),
      limit(50),
    );
    this.lobbyUnsub = onSnapshot(
      q,
      (snapshot) => {
        this.ngZone.run(() => {
          this.rawLobbyRooms = snapshot.docs.map((d) => ({
            ...(d.data() as Room),
            id: d.id,
          }));
          this.refreshFilteredLobbyRooms();
        });
      },
      (err) => {
        console.error('Lobby listener error:', err);
      },
    );

    this.lobbyStaleInterval = setInterval(() => {
      this.ngZone.run(() => {
        this.refreshFilteredLobbyRooms();
      });
    }, LOBBY_STALE_REFRESH_MS);
  }

  private unsubscribeFromLobby(): void {
    if (this.lobbyUnsub) {
      this.lobbyUnsub();
      this.lobbyUnsub = null;
    }
    if (this.lobbyStaleInterval) {
      clearInterval(this.lobbyStaleInterval);
      this.lobbyStaleInterval = null;
    }
    this.rawLobbyRooms = [];
    this._availableRooms.set([]);
  }

  private refreshFilteredLobbyRooms(): void {
    const now = Date.now();
    const fresh = this.rawLobbyRooms.filter((room) =>
      this.isRoomFresh(room, now),
    );
    this._availableRooms.set(fresh);
  }

  private isRoomFresh(room: Room, now: number): boolean {
    const creator = room.players?.find((p) => p.uid === room.creatorId);
    const creatorLastSeen = creator?.lastSeen ?? room.updatedAt ?? 0;
    return now - creatorLastSeen <= STALE_MS;
  }

  // === Active Room Listener & Lifecycle ===

  private enterRoom(room: Room): void {
    this.unsubscribeFromLobby();
    this.cleanupActiveRoom();

    this.leavingSelf = false;
    this.unloadSent = false;
    this.activeRoomId = room.id;
    this.timeoutInFlight = false;
    this.nextTimeoutAttemptAt = 0;

    this._currentRoom.set(room);
    this.syncTurnTimer(room);
    if (this.auth.firebaseAuthReady()) {
      this.subscribeToRoom(room.id);
    }
    this.startHeartbeat(room.id);
  }

  private subscribeToRoom(roomId: string): void {
    this.unsubscribeFromRoom();

    const roomRef = doc(db, 'rooms', roomId);
    this.roomUnsub = onSnapshot(
      roomRef,
      (snap) => {
        this.ngZone.run(() => {
          if (this.activeRoomId !== roomId) return;

          if (!snap.exists()) {
            if (snap.metadata.fromCache) return;
            const wasSelfLeave = this.leavingSelf;
            this.cleanupActiveRoom();
            if (!wasSelfLeave) {
              this._notification.set('The room has been closed by the host.');
            }
            return;
          }

          const room = { ...(snap.data() as Room), id: snap.id };
          this.applyRoomState(room, snap.metadata.fromCache);
        });
      },
      (err) => {
        console.error('Room listener error:', err);
      },
    );
  }

  private applyRoomState(room: Room, fromCache = false): void {
    if (this.activeRoomId !== room.id) return;

    const uid = this.auth.getUserId();
    const current = this._currentRoom();
    if (current && current.id === room.id) {
      if (fromCache && room.updatedAt < current.updatedAt) {
        return;
      }
      if (
        fromCache &&
        room.updatedAt <= current.updatedAt &&
        uid &&
        !room.players?.some((p) => p.uid === uid)
      ) {
        return;
      }
      if (
        room.updatedAt < current.updatedAt &&
        (room.gameState?.history?.length ?? 0) <=
          (current.gameState?.history?.length ?? 0)
      ) {
        return;
      }
    }

    if (uid && !room.players?.some((p) => p.uid === uid)) {
      const wasSelfLeave = this.leavingSelf;
      this.cleanupActiveRoom();
      if (!wasSelfLeave) {
        this._notification.set(
          'You have been removed from the room due to inactivity.',
        );
      }
      return;
    }

    const prevStatus = this._currentRoom()?.status;
    this._currentRoom.set(room);

    if (prevStatus === 'playing' && room.status === 'finished') {
      this.analytics.event('finish_room_game', {
        digits: room.gameState?.length || 0,
        steps: room.gameState?.history?.length || 0,
        winner: room.gameState?.winnerName || '',
      });
    }

    this.syncTurnTimer(room);
  }

  private unsubscribeFromRoom(): void {
    if (this.roomUnsub) {
      this.roomUnsub();
      this.roomUnsub = null;
    }
  }

  private cleanupActiveRoom(): void {
    this.activeRoomId = null;
    this.unsubscribeFromRoom();
    this.stopTimer();
    this.stopHeartbeat();
    this.timeoutInFlight = false;
    this.nextTimeoutAttemptAt = 0;
    this._currentRoom.set(null);
    this._turnTimeRemaining.set(DEFAULT_TURN_SECONDS);
  }

  // === Local Turn Countdown & Idempotent Timeout ===

  private syncTurnTimer(room: Room): void {
    if (room.status !== 'playing' || !room.gameState?.turnExpiresAt) {
      this.stopTimer();
      return;
    }

    const { turnStartedAt, turnExpiresAt } = room.gameState;
    const turnKey = `${room.id}:${turnStartedAt}`;

    if (this.activeTimerTurnKey === turnKey && this.timerInterval !== null) {
      return;
    }

    this.stopTimer();
    this.activeTimerTurnKey = turnKey;

    const tick = () => {
      if (this.activeRoomId !== room.id) {
        this.stopTimer();
        return;
      }

      const remaining = Math.max(
        0,
        Math.ceil((turnExpiresAt - Date.now()) / 1000),
      );
      this._turnTimeRemaining.set(remaining);

      if (
        remaining === 0 &&
        !this.timeoutInFlight &&
        Date.now() >= this.nextTimeoutAttemptAt
      ) {
        void this.triggerTimeout(room.id, turnStartedAt);
      }
    };

    tick();
    this.timerInterval = setInterval(() => {
      this.ngZone.run(tick);
    }, TURN_TIMER_INTERVAL_MS);
  }

  private stopTimer(): void {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    this.activeTimerTurnKey = null;
    this.timeoutInFlight = false;
    this.nextTimeoutAttemptAt = 0;
    this._turnTimeRemaining.set(DEFAULT_TURN_SECONDS);
  }

  private async triggerTimeout(
    roomId: string,
    expectedTurnStartedAt: number,
  ): Promise<void> {
    const token = this.auth.getToken();
    if (!token || this.activeRoomId !== roomId) return;

    const expectedTurnKey = `${roomId}:${expectedTurnStartedAt}`;
    this.timeoutInFlight = true;
    try {
      const updated = await firstValueFrom(
        this.http.post<Room>(
          `/api/rooms/${encodeURIComponent(roomId)}/timeout`,
          {},
          { headers: this.buildHeaders(token) },
        ),
      );
      this.applyRoomState(updated);
      if (
        this.activeRoomId === roomId &&
        updated.status === 'playing' &&
        updated.gameState?.turnStartedAt === expectedTurnStartedAt
      ) {
        this.nextTimeoutAttemptAt = Date.now() + 2_000;
      }
    } catch (err) {
      if (
        err instanceof HttpErrorResponse &&
        (err.status === 404 || err.status === 401 || err.status === 403)
      ) {
        if (this.activeRoomId === roomId) {
          this.cleanupActiveRoom();
        }
        return;
      }
      if (
        this.activeRoomId === roomId &&
        this.activeTimerTurnKey === expectedTurnKey
      ) {
        this.nextTimeoutAttemptAt = Date.now() + 2_000;
      }
      console.error('Error triggering turn timeout:', err);
    } finally {
      this.timeoutInFlight = false;
    }
  }

  // === Heartbeat & Unload Cleanup ===

  private startHeartbeat(roomId: string): void {
    this.stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      void this.sendHeartbeat(roomId);
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private async sendHeartbeat(roomId: string): Promise<void> {
    if (this.activeRoomId !== roomId) return;
    const token = this.auth.getToken();
    if (!token) {
      this.cleanupActiveRoom();
      return;
    }

    try {
      const res = await firstValueFrom(
        this.http.post<HeartbeatResponse>(
          `/api/rooms/${encodeURIComponent(roomId)}/heartbeat`,
          {},
          { headers: this.buildHeaders(token) },
        ),
      );
      if (res.deleted && this.activeRoomId === roomId) {
        const wasSelfLeave = this.leavingSelf;
        this.cleanupActiveRoom();
        if (!wasSelfLeave) {
          this._notification.set('The room has been closed by the host.');
        }
      }
    } catch (err) {
      if (
        err instanceof HttpErrorResponse &&
        (err.status === 404 || err.status === 401 || err.status === 403)
      ) {
        if (this.activeRoomId === roomId) {
          const wasSelfLeave = this.leavingSelf;
          this.cleanupActiveRoom();
          if (!wasSelfLeave && err.status === 404) {
            this._notification.set('The room has been closed by the host.');
          }
        }
        return;
      }
      console.error('Heartbeat error:', err);
    }
  }

  private handleUnload = (): void => {
    if (this.unloadSent) return;
    const room = this._currentRoom();
    const token = this.auth.getToken() ?? this.lastToken;
    if (!room || !token) return;

    this.unloadSent = true;
    fetch(`/api/rooms/${encodeURIComponent(room.id)}/leave`, {
      method: 'POST',
      keepalive: true,
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }).catch(() => {});
  };

  // === Helpers ===

  private buildHeaders(token: string): HttpHeaders {
    return new HttpHeaders({ Authorization: `Bearer ${token}` });
  }

  private extractErrorMessage(err: unknown, fallback: string): string {
    if (err instanceof HttpErrorResponse) {
      const msg = err.error?.message;
      if (Array.isArray(msg) && msg.length > 0) {
        return String(msg[0]);
      }
      if (typeof msg === 'string' && msg.trim()) {
        return msg;
      }
      if (err.message) {
        return err.message;
      }
    } else if (err instanceof Error && err.message) {
      return err.message;
    }
    return fallback;
  }
}
