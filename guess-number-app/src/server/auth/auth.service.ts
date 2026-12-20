import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { nanoid } from 'nanoid';
import { FirestoreService } from '../firestore/firestore.service';
import { FirebaseAuthAdminService } from './firebase-auth-admin.service';
import { LoginResponse } from '../../common/types/auth';

const DEFAULT_STATS = () => ({
  3: { wins: 0, totalGuesses: 0 },
  4: { wins: 0, totalGuesses: 0 },
  5: { wins: 0, totalGuesses: 0 },
});

@Injectable()
export class AuthService {
  constructor(
    private jwt: JwtService,
    private firestore: FirestoreService,
    private firebaseAuthAdmin: FirebaseAuthAdminService,
  ) {}

  async loginWithGoogle(idToken: string): Promise<LoginResponse> {
    const decoded = await this.firebaseAuthAdmin.verifyIdToken(idToken);
    const provider = decoded.firebase?.sign_in_provider;
    const googleIdentities = decoded.firebase?.identities?.['google.com'];
    const googleSub = Array.isArray(googleIdentities) ? googleIdentities[0] : undefined;

    if (provider !== 'google.com' || typeof googleSub !== 'string' || !googleSub) {
      throw new UnauthorizedException('Invalid Google Firebase token');
    }

    const uid = googleSub;
    const playerRef = this.firestore.collection('players').doc(uid);
    const snap = await playerRef.get();
    const isNewPlayer = !snap.exists;

    let displayName: string;
    if (isNewPlayer) {
      displayName = `Player_${nanoid(5)}`;
      await playerRef.set({
        uid,
        displayName,
        totalWins: 0,
        roomWins: 0,
        joinLeaderboard: true,
        stats: DEFAULT_STATS(),
        currentRoomId: null,
      });
    } else {
      const data = snap.data();
      displayName = data?.['displayName'] || `Player_${nanoid(5)}`;
    }

    const token = this.jwt.sign({ uid, displayName, isGuest: false });
    return {
      token,
      user: { uid, displayName, authState: 'authenticated', isNewPlayer },
    };
  }

  async loginAsGuest(): Promise<LoginResponse> {
    const uid = `guest_${nanoid()}`;
    const displayName = 'Guest';

    const token = this.jwt.sign({ uid, displayName, isGuest: true });
    return {
      token,
      user: { uid, displayName, authState: 'guest' },
    };
  }

  verifyToken(token: string): { uid: string; displayName: string; isGuest: boolean } | null {
    try {
      return this.jwt.verify(token) as { uid: string; displayName: string; isGuest: boolean };
    } catch {
      return null;
    }
  }
}
