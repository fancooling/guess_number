import { Injectable, inject, signal, NgZone } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { Capacitor } from '@capacitor/core';
import { GoogleAuth } from '@codetrix-studio/capacitor-google-auth';
import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithCredential,
  signInWithPopup,
  signOut as firebaseSignOut,
  User,
} from 'firebase/auth';
import { jwtDecode } from 'jwt-decode';
import { AuthState, AuthUser, LoginResponse } from '../../common/types/auth';
import { environment } from '../../environments/environment';
import { firebaseAuth } from '../firebase.config';
import { AnalyticsService } from './analytics.service';

@Injectable({
  providedIn: 'root'
})
export class AuthService {
  private http = inject(HttpClient);
  private ngZone = inject(NgZone);
  private analytics = inject(AnalyticsService);

  private _user = signal<AuthUser | null>(null);
  private _authState = signal<AuthState>('guest');
  private _displayName = signal<string>('Guest');
  private _token = signal<string | null>(null);
  private _showNamePrompt = signal<boolean>(false);
  private _firebaseAuthReady = signal<boolean>(false);
  private _authError = signal<string | null>(null);

  private isNative = Capacitor.isNativePlatform();
  private firebaseAuthSyncSeq = 0;

  authState = this._authState.asReadonly();
  displayName = this._displayName.asReadonly();
  user = this._user.asReadonly();
  token = this._token.asReadonly();
  showNamePrompt = this._showNamePrompt.asReadonly();
  firebaseAuthReady = this._firebaseAuthReady.asReadonly();
  authError = this._authError.asReadonly();

  constructor() {
    this.restoreSession();
    onAuthStateChanged(firebaseAuth, (fbUser) => {
      if (this._authState() === 'authenticated' && this._firebaseAuthReady()) {
        if (!fbUser || this.getFirebaseGoogleSub(fbUser) !== this._user()?.uid) {
          this.ngZone.run(() => this.clearSession());
        }
      }
    });
    if (this.isNative) {
      GoogleAuth.initialize({
        clientId: environment.googleClientId,
        scopes: ['profile', 'email'],
      });
    }
  }

  private getFirebaseGoogleSub(fbUser: User | null): string | null {
    if (!fbUser) return null;
    return fbUser.providerData.find((p) => p.providerId === 'google.com')?.uid ?? null;
  }

  private restoreSession(): void {
    const token = localStorage.getItem('auth_token');
    const userJson = localStorage.getItem('auth_user');
    if (token && userJson) {
      try {
        const user: AuthUser = JSON.parse(userJson);
        this._token.set(token);
        this._user.set(user);
        this._authState.set(user.authState);
        this._displayName.set(user.displayName);
        this.analytics.setUserId(user.uid);

        if (user.authState === 'authenticated') {
          const syncSeq = ++this.firebaseAuthSyncSeq;
          this._firebaseAuthReady.set(false);
          void this.restoreFirebaseAuth(user.uid, token, syncSeq);
        } else {
          this._firebaseAuthReady.set(false);
          firebaseSignOut(firebaseAuth).catch(() => {});
        }
      } catch {
        this.clearSession();
      }
    } else {
      this._authState.set('guest');
      this._firebaseAuthReady.set(false);
      firebaseSignOut(firebaseAuth).catch(() => {});
    }
  }

  async signInWithGoogle(): Promise<void> {
    this._authError.set(null);
    const syncSeq = ++this.firebaseAuthSyncSeq;

    try {
      let idToken: string;
      if (this.isNative) {
        const nativeResult = await GoogleAuth.signIn();
        const nativeIdToken = nativeResult.authentication?.idToken;
        if (!nativeIdToken) {
          throw new Error('Missing native Google ID token');
        }
        const credential = GoogleAuthProvider.credential(nativeIdToken);
        const result = await signInWithCredential(firebaseAuth, credential);
        idToken = await result.user.getIdToken();
      } else {
        const provider = new GoogleAuthProvider();
        const result = await signInWithPopup(firebaseAuth, provider);
        idToken = await result.user.getIdToken();
      }

      if (this.firebaseAuthSyncSeq !== syncSeq) {
        return;
      }

      try {
        const response = await firstValueFrom(
          this.http.post<LoginResponse>('/api/auth/google', { idToken }),
        );
        if (this.firebaseAuthSyncSeq !== syncSeq) {
          return;
        }
        this.ngZone.run(() => {
          this.setSession(response, true);
        });
      } catch (backendErr) {
        await firebaseSignOut(firebaseAuth).catch(() => {});
        console.error('Backend Google sign-in failed:', backendErr);
        this.ngZone.run(() => {
          this._firebaseAuthReady.set(false);
          this._authError.set('Sign-in failed on server. Please try again.');
        });
      }
    } catch (e: any) {
      const code = typeof e?.code === 'string' ? e.code : '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        return;
      }
      console.error('Google sign-in failed:', e);
      this.ngZone.run(() => {
        this._authError.set('Google sign-in failed. Please try again.');
      });
    }
  }

  async signInAsGuest(): Promise<void> {
    this._authError.set(null);
    const response = await firstValueFrom(this.http.post<LoginResponse>('/api/auth/guest', {}));
    this.setSession(response, false);
  }

  signOut(): void {
    if (this.isNative) {
      GoogleAuth.signOut().catch(() => {});
    }
    this.clearSession();
  }

  isLoggedIn(): boolean {
    return this._token() !== null;
  }

  getUserId(): string | null {
    return this._user()?.uid || null;
  }

  getToken(): string | null {
    return this._token();
  }

  updateDisplayName(name: string): void {
    this._displayName.set(name);
    const user = this._user();
    if (user) {
      const updated = { ...user, displayName: name };
      this._user.set(updated);
      localStorage.setItem('auth_user', JSON.stringify(updated));
    }
  }

  dismissNamePrompt(): void {
    this._showNamePrompt.set(false);
  }

  private setSession(response: LoginResponse, firebaseReady: boolean): void {
    this.firebaseAuthSyncSeq++;
    this._authError.set(null);
    this._token.set(response.token);
    this._user.set(response.user);
    this._authState.set(response.user.authState);
    this._displayName.set(response.user.displayName);
    localStorage.setItem('auth_token', response.token);
    localStorage.setItem('auth_user', JSON.stringify(response.user));
    this.analytics.setUserId(response.user.uid);
    if (response.user.isNewPlayer) {
      this._showNamePrompt.set(true);
    }

    if (firebaseReady && response.user.authState === 'authenticated') {
      this._firebaseAuthReady.set(true);
    } else {
      this._firebaseAuthReady.set(false);
      firebaseSignOut(firebaseAuth).catch(() => {});
    }
  }

  private async restoreFirebaseAuth(
    expectedUid: string,
    storedToken: string,
    syncSeq: number,
  ): Promise<void> {
    try {
      await firebaseAuth.authStateReady();
      if (this.firebaseAuthSyncSeq !== syncSeq) return;

      const fbUser = firebaseAuth.currentUser;
      if (!fbUser || this.getFirebaseGoogleSub(fbUser) !== expectedUid) {
        this.ngZone.run(() => this.clearSession());
        return;
      }

      let decoded: { uid?: string; exp?: number };
      try {
        decoded = jwtDecode<{ uid?: string; exp?: number }>(storedToken);
      } catch {
        this.ngZone.run(() => this.clearSession());
        return;
      }

      if (decoded.uid !== expectedUid) {
        this.ngZone.run(() => this.clearSession());
        return;
      }

      if (!decoded.exp || decoded.exp * 1000 <= Date.now() + 60_000) {
        const idToken = await fbUser.getIdToken();
        if (this.firebaseAuthSyncSeq !== syncSeq) return;

        const response = await firstValueFrom(
          this.http.post<LoginResponse>('/api/auth/google', { idToken }),
        );
        if (this.firebaseAuthSyncSeq !== syncSeq) return;

        if (response.user.uid !== expectedUid) {
          this.ngZone.run(() => this.clearSession());
          return;
        }

        this.ngZone.run(() => this.setSession(response, true));
        return;
      }

      this.ngZone.run(() => this._firebaseAuthReady.set(true));
    } catch (e) {
      if (this.firebaseAuthSyncSeq !== syncSeq) return;
      console.error('Failed to restore Firebase Auth session:', e);
      this.ngZone.run(() => this.clearSession());
    }
  }

  private clearSession(): void {
    this.firebaseAuthSyncSeq++;
    this._token.set(null);
    this._user.set(null);
    this._authState.set('guest');
    this._displayName.set('Guest');
    this._firebaseAuthReady.set(false);
    this._authError.set(null);
    localStorage.removeItem('auth_token');
    localStorage.removeItem('auth_user');
    this.analytics.clearUserId();
    firebaseSignOut(firebaseAuth).catch(() => {});
  }
}
