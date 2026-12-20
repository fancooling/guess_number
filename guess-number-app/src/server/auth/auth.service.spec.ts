import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service';
import { AuthController } from './auth.controller';
import { createJwtModuleOptions } from './auth.module';
import { FirebaseAuthAdminService } from './firebase-auth-admin.service';
import { FirestoreService } from '../firestore/firestore.service';

describe('AuthService & AuthController & AuthModule', () => {
  let service: AuthService;
  let controller: AuthController;
  let jwt: jest.Mocked<JwtService>;
  let firestore: jest.Mocked<FirestoreService>;
  let firebaseAuthAdmin: jest.Mocked<FirebaseAuthAdminService>;
  let mockDocRef: { get: jest.Mock; set: jest.Mock };
  const originalJwtSecret = process.env['JWT_SECRET'];

  beforeEach(() => {
    jwt = {
      sign: jest.fn().mockReturnValue('mock-jwt-token'),
      verify: jest.fn(),
    } as any;

    mockDocRef = {
      get: jest.fn(),
      set: jest.fn().mockResolvedValue(undefined),
    };

    firestore = {
      collection: jest.fn().mockReturnValue({
        doc: jest.fn().mockReturnValue(mockDocRef),
      }),
    } as any;

    firebaseAuthAdmin = {
      verifyIdToken: jest.fn(),
    } as any;

    process.env['JWT_SECRET'] = 'test-jwt-secret';
    service = new AuthService(jwt, firestore, firebaseAuthAdmin);
    controller = new AuthController(service);
  });

  afterAll(() => {
    if (originalJwtSecret === undefined) {
      delete process.env['JWT_SECRET'];
    } else {
      process.env['JWT_SECRET'] = originalJwtSecret;
    }
  });

  describe('fail-fast environment validation', () => {
    it('throws when JWT_SECRET is unset', () => {
      delete process.env['JWT_SECRET'];
      expect(() => createJwtModuleOptions()).toThrow(
        'JWT_SECRET environment variable is required',
      );
    });

    it('throws when JWT_SECRET is whitespace-only', () => {
      process.env['JWT_SECRET'] = '   \n\t  ';
      expect(() => createJwtModuleOptions()).toThrow(
        'JWT_SECRET environment variable is required',
      );
    });

    it('returns trimmed JWT options when JWT_SECRET is set', () => {
      process.env['JWT_SECRET'] = '  some-strong-secret \n ';
      expect(createJwtModuleOptions()).toEqual({
        secret: 'some-strong-secret',
        signOptions: { expiresIn: '7d' },
      });
    });
  });

  describe('loginAsGuest', () => {
    it('returns guest user with temporary uid', async () => {
      const result = await service.loginAsGuest();

      expect(result.token).toBe('mock-jwt-token');
      expect(firebaseAuthAdmin.verifyIdToken).not.toHaveBeenCalled();
      expect(result.user.uid).toMatch(/^guest_/);
      expect(result.user.displayName).toBe('Guest');
      expect(result.user.authState).toBe('guest');
      expect(jwt.sign).toHaveBeenCalledWith(expect.objectContaining({ isGuest: true }));
    });

    it('generates unique uids for each guest', async () => {
      const r1 = await service.loginAsGuest();
      const r2 = await service.loginAsGuest();
      expect(r1.user.uid).not.toBe(r2.user.uid);
    });
  });

  describe('verifyToken', () => {
    it('returns decoded payload for valid token', () => {
      jwt.verify.mockReturnValue({ uid: 'uid1', displayName: 'Test', isGuest: false } as any);

      const result = service.verifyToken('valid-token');
      expect(result).toEqual({ uid: 'uid1', displayName: 'Test', isGuest: false });
    });

    it('returns null for invalid token', () => {
      jwt.verify.mockImplementation(() => {
        throw new Error('invalid');
      });

      const result = service.verifyToken('bad-token');
      expect(result).toBeNull();
    });
  });

  describe('loginWithGoogle', () => {
    it('extracts google sub from Firebase ID token and creates Firestore player doc for new users', async () => {
      firebaseAuthAdmin.verifyIdToken.mockResolvedValue({
        uid: 'firebase-opaque-uid-1',
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': ['google-sub-1'] },
        },
      } as any);
      mockDocRef.get.mockResolvedValue({ exists: false });

      const result = await service.loginWithGoogle('fake-firebase-id-token');

      expect(firebaseAuthAdmin.verifyIdToken).toHaveBeenCalledWith('fake-firebase-id-token');
      expect(firestore.collection).toHaveBeenCalledWith('players');
      expect(firestore.collection('players').doc).toHaveBeenCalledWith('google-sub-1');
      expect(result.token).toBe('mock-jwt-token');
      expect(result.user.uid).toBe('google-sub-1');
      expect(result.user.displayName).toMatch(/^Player_/);
      expect(result.user.authState).toBe('authenticated');
      expect(result.user.isNewPlayer).toBe(true);
      expect(jwt.sign).toHaveBeenCalledWith({
        uid: 'google-sub-1',
        displayName: result.user.displayName,
        isGuest: false,
      });
      expect(mockDocRef.set).toHaveBeenCalledWith(
        expect.objectContaining({
          uid: 'google-sub-1',
          displayName: result.user.displayName,
          totalWins: 0,
          roomWins: 0,
          joinLeaderboard: true,
          currentRoomId: null,
          stats: {
            3: { wins: 0, totalGuesses: 0 },
            4: { wins: 0, totalGuesses: 0 },
            5: { wins: 0, totalGuesses: 0 },
          },
        }),
      );
    });

    it('reads displayName from Firestore for existing users without overwriting', async () => {
      firebaseAuthAdmin.verifyIdToken.mockResolvedValue({
        uid: 'firebase-opaque-uid-2',
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': ['google-sub-2'] },
        },
      } as any);
      mockDocRef.get.mockResolvedValue({
        exists: true,
        data: () => ({ displayName: 'Alice' }),
      });

      const result = await service.loginWithGoogle('fake-firebase-id-token');

      expect(result.user).toEqual({
        uid: 'google-sub-2',
        displayName: 'Alice',
        authState: 'authenticated',
        isNewPlayer: false,
      });
      expect(mockDocRef.set).not.toHaveBeenCalled();
    });

    it('rejects non-google sign-in providers with UnauthorizedException', async () => {
      firebaseAuthAdmin.verifyIdToken.mockResolvedValue({
        uid: 'anon-uid',
        firebase: {
          sign_in_provider: 'anonymous',
          identities: {},
        },
      } as any);

      await expect(service.loginWithGoogle('anon-token')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(mockDocRef.get).not.toHaveBeenCalled();
    });

    it('rejects tokens missing google.com identity sub with UnauthorizedException', async () => {
      firebaseAuthAdmin.verifyIdToken.mockResolvedValue({
        uid: 'firebase-uid-no-sub',
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': [] },
        },
      } as any);

      await expect(service.loginWithGoogle('missing-sub-token')).rejects.toThrow(
        UnauthorizedException,
      );
      expect(mockDocRef.get).not.toHaveBeenCalled();
    });
  });

  describe('POST /api/auth/google', () => {
    it('returns 400 BadRequestException on missing or non-string idToken', async () => {
      await expect(controller.loginWithGoogle(undefined)).rejects.toThrow(BadRequestException);
      await expect(controller.loginWithGoogle({})).rejects.toThrow(BadRequestException);
      await expect(controller.loginWithGoogle({ idToken: '' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(controller.loginWithGoogle({ idToken: 12345 })).rejects.toThrow(
        BadRequestException,
      );
      await expect(controller.loginWithGoogle({ idToken: { nested: true } })).rejects.toThrow(
        BadRequestException,
      );
      expect(firebaseAuthAdmin.verifyIdToken).not.toHaveBeenCalled();
    });

    it('returns 401 UnauthorizedException on Firebase auth/* verification error', async () => {
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const firebaseError = Object.assign(new Error('Decoding Firebase ID token failed'), {
        code: 'auth/argument-error',
      });
      firebaseAuthAdmin.verifyIdToken.mockRejectedValue(firebaseError);

      await expect(controller.loginWithGoogle({ idToken: 'bogus-token' })).rejects.toThrow(
        UnauthorizedException,
      );
      errorSpy.mockRestore();
    });

    it('returns 401 UnauthorizedException when provider check fails', async () => {
      firebaseAuthAdmin.verifyIdToken.mockResolvedValue({
        uid: 'pw-uid',
        firebase: { sign_in_provider: 'password', identities: {} },
      } as any);

      await expect(controller.loginWithGoogle({ idToken: 'pw-token' })).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('propagates unexpected Firestore errors instead of masking them as 401', async () => {
      firebaseAuthAdmin.verifyIdToken.mockResolvedValue({
        uid: 'fb-uid-err',
        firebase: {
          sign_in_provider: 'google.com',
          identities: { 'google.com': ['google-sub-err'] },
        },
      } as any);
      mockDocRef.get.mockRejectedValue(new Error('Firestore unavailable'));

      await expect(controller.loginWithGoogle({ idToken: 'valid-token' })).rejects.toThrow(
        'Firestore unavailable',
      );
      await expect(controller.loginWithGoogle({ idToken: 'valid-token' })).rejects.not.toThrow(
        UnauthorizedException,
      );
    });
  });
});
