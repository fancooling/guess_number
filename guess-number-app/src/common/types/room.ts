export type RoomStatus = 'waiting' | 'playing' | 'finished';

export interface RoomPlayer {
  uid: string;
  displayName: string;
  lastSeen: number;
}

export interface RoomGuessResult {
  playerId: string;
  playerName: string;
  guess: string;
  greenLights: number;
  yellowLights: number;
  timestamp: number;
}

export interface RoomGameState {
  length: number;
  currentTurnPlayerId: string;
  turnOrder: string[];
  turnStartedAt: number;
  turnExpiresAt: number;
  history: RoomGuessResult[];
  winnerId?: string;
  winnerName?: string;
}

export interface Room {
  id: string;
  name: string;
  creatorId: string;
  creatorName: string;
  status: RoomStatus;
  players: RoomPlayer[];
  gameState?: RoomGameState;
  createdAt: number;
  updatedAt: number;
}

export interface RoomSecret {
  targetNumber: string;
}
