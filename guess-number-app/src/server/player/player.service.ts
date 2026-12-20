import { Injectable, NotFoundException } from '@nestjs/common';
import { FirestoreService } from '../firestore/firestore.service';
import { RoomService } from '../room/room.service';
import {
  PlayerStats,
  LeaderboardEntry,
  LengthStats,
  PlayerProfile,
} from '../../common/types/player';

const DEFAULT_STATS = (): { [key: number]: LengthStats } => ({
  3: { wins: 0, totalGuesses: 0 },
  4: { wins: 0, totalGuesses: 0 },
  5: { wins: 0, totalGuesses: 0 },
});

@Injectable()
export class PlayerService {
  constructor(
    private firestore: FirestoreService,
    private roomService: RoomService,
  ) {}

  async saveGameResult(
    uid: string,
    displayName: string,
    length: number,
    guessCount: number,
    isRoomWin = false,
  ): Promise<void> {
    const playerRef = this.firestore.collection('players').doc(uid);

    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(playerRef);

      if (snap.exists) {
        const data = snap.data() || {};

        // Skip saving if player opted out of leaderboard
        if (data['joinLeaderboard'] === false) {
          return;
        }

        const existingStats: { [key: number]: LengthStats } = data['stats']
          ? { ...data['stats'] }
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
        const roomWins = (data['roomWins'] || 0) + (isRoomWin ? 1 : 0);

        tx.update(playerRef, {
          stats: existingStats,
          totalWins,
          roomWins,
        });
      } else {
        const stats = DEFAULT_STATS();
        stats[length] = { wins: 1, totalGuesses: guessCount };

        tx.set(playerRef, {
          uid,
          displayName,
          totalWins: 1,
          roomWins: isRoomWin ? 1 : 0,
          joinLeaderboard: true,
          stats,
          currentRoomId: null,
        });
      }
    });
  }

  async getPlayerStats(uid: string): Promise<PlayerStats | null> {
    const snap = await this.firestore.collection('players').doc(uid).get();
    if (!snap.exists) return null;

    const data = snap.data();
    if (!data || !data['displayName']) return null;

    return {
      uid,
      displayName: data['displayName'],
      totalWins: Number(data['totalWins'] ?? 0),
      roomWins: Number(data['roomWins'] ?? 0),
      joinLeaderboard: data['joinLeaderboard'] !== false,
      stats: data['stats'] || {},
    };
  }

  async getLeaderboard(): Promise<LeaderboardEntry[]> {
    const snapshot = await this.firestore
      .collection('players')
      .where('joinLeaderboard', '==', true)
      .orderBy('totalWins', 'desc')
      .limit(100)
      .get();

    const entries: LeaderboardEntry[] = [];
    for (const doc of snapshot.docs) {
      const data = doc.data();
      if (!data || !data['displayName']) continue;
      entries.push({
        uid: doc.id,
        displayName: data['displayName'],
        totalWins: Number(data['totalWins'] ?? 0),
        roomWins: Number(data['roomWins'] ?? 0),
        joinLeaderboard: data['joinLeaderboard'] !== false,
        stats: data['stats'] || {},
      });
    }

    return entries;
  }

  async updateProfile(uid: string, profile: PlayerProfile): Promise<void> {
    const playerRef = this.firestore.collection('players').doc(uid);

    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(playerRef);
      if (!snap.exists) {
        throw new NotFoundException('Player not found');
      }

      if (!profile.joinLeaderboard) {
        tx.update(playerRef, {
          displayName: profile.displayName,
          joinLeaderboard: false,
          totalWins: 0,
          roomWins: 0,
          stats: DEFAULT_STATS(),
        });
      } else {
        tx.update(playerRef, {
          displayName: profile.displayName,
          joinLeaderboard: true,
        });
      }
    });
  }

  async deleteAccount(uid: string): Promise<void> {
    await this.roomService.leaveRoom(uid);
    await this.firestore.collection('players').doc(uid).delete();
  }

  getAverageGuesses(
    stats: { [key: number]: LengthStats },
    length: number,
  ): number | null {
    const lengthStats = stats[length];
    if (!lengthStats || lengthStats.wins === 0) return null;
    return Math.round((lengthStats.totalGuesses / lengthStats.wins) * 10) / 10;
  }
}
