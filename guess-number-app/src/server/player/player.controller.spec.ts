import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PlayerController } from './player.controller';
import { PlayerService } from './player.service';

describe('PlayerController', () => {
  let controller: PlayerController;
  let playerService: jest.Mocked<PlayerService>;

  beforeEach(() => {
    playerService = {
      getLeaderboard: jest.fn(),
      getPlayerStats: jest.fn(),
      updateProfile: jest.fn().mockResolvedValue(undefined),
      deleteAccount: jest.fn(),
      saveGameResult: jest.fn(),
    } as any;

    controller = new PlayerController(playerService);
  });

  describe('updateProfile validation (P0-2)', () => {
    const authReq = { user: { uid: 'u1', displayName: 'Alice', isGuest: false } };

    it('rejects non-string displayName with BadRequestException instead of TypeError', async () => {
      for (const badDisplayName of [123, {}, [], null, undefined]) {
        await expect(
          controller.updateProfile(authReq, {
            displayName: badDisplayName as any,
            joinLeaderboard: true,
          }),
        ).rejects.toThrow(BadRequestException);
      }
      expect(playerService.updateProfile).not.toHaveBeenCalled();
    });

    it('rejects omitted or non-boolean joinLeaderboard with BadRequestException so stats are not wiped', async () => {
      for (const badFlag of [undefined, null, 'true', 'false', 1, 0, {}]) {
        await expect(
          controller.updateProfile(authReq, {
            displayName: 'Alice',
            joinLeaderboard: badFlag as any,
          }),
        ).rejects.toThrow(BadRequestException);
      }
      expect(playerService.updateProfile).not.toHaveBeenCalled();
    });

    it('rejects guest users with ForbiddenException', async () => {
      const guestReq = { user: { uid: 'guest_1', displayName: 'Guest', isGuest: true } };
      await expect(
        controller.updateProfile(guestReq, {
          displayName: 'Guest',
          joinLeaderboard: true,
        }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('accepts valid string displayName and boolean joinLeaderboard', async () => {
      const res = await controller.updateProfile(authReq, {
        displayName: '  Alice  ',
        joinLeaderboard: true,
      });

      expect(res).toEqual({ ok: true, displayName: 'Alice', joinLeaderboard: true });
      expect(playerService.updateProfile).toHaveBeenCalledWith('u1', {
        displayName: 'Alice',
        joinLeaderboard: true,
      });
    });
  });

  describe('getPlayerStats (:uid validation)', () => {
    it('rejects invalid :uid values with 400 BadRequestException before calling PlayerService', async () => {
      for (const badUid of ['bad/uid', 'bad%2Fuid', '..', 'a..b', 'user/1', '']) {
        await expect(controller.getPlayerStats(badUid)).rejects.toThrow(
          new BadRequestException('Invalid ID format'),
        );
      }
      expect(playerService.getPlayerStats).not.toHaveBeenCalled();
    });

    it('accepts valid :uid values and queries PlayerService', async () => {
      const mockStats = {
        uid: 'user_123-abc',
        displayName: 'Alice',
        totalWins: 2,
        roomWins: 1,
        joinLeaderboard: true,
        stats: {},
      };
      playerService.getPlayerStats.mockResolvedValue(mockStats);

      const result = await controller.getPlayerStats('user_123-abc');
      expect(result).toEqual(mockStats);
      expect(playerService.getPlayerStats).toHaveBeenCalledWith('user_123-abc');
    });
  });

  describe('getProfile', () => {
    it('rejects guest users with 403 ForbiddenException', async () => {
      const guestReq = { user: { uid: 'guest_1', displayName: 'Guest', isGuest: true } };
      await expect(controller.getProfile(guestReq)).rejects.toThrow(
        new ForbiddenException('Guests do not have a profile'),
      );
      expect(playerService.getPlayerStats).not.toHaveBeenCalled();
    });
  });

  describe('saveGameResult validation', () => {
    const authReq = { user: { uid: 'u1', displayName: 'Alice', isGuest: false } };

    it('rejects booleans, strings, non-integers, and out-of-range values with 400 BadRequestException', async () => {
      const invalidPayloads = [
        { length: true, guessCount: 3 },
        { length: 4, guessCount: true },
        { length: false, guessCount: 3 },
        { length: '4', guessCount: 3 },
        { length: 4, guessCount: '3' },
        { length: 4.5, guessCount: 3 },
        { length: 4, guessCount: 2.5 },
        { length: 0, guessCount: 3 },
        { length: 11, guessCount: 3 },
        { length: 4, guessCount: 0 },
        { length: null, guessCount: 3 },
        undefined,
      ];

      for (const payload of invalidPayloads) {
        await expect(
          controller.saveGameResult(authReq, payload as any),
        ).rejects.toThrow(BadRequestException);
      }
      expect(playerService.saveGameResult).not.toHaveBeenCalled();
    });

    it('accepts valid integer numbers for length and guessCount', async () => {
      const res = await controller.saveGameResult(authReq, {
        length: 4,
        guessCount: 3,
      });

      expect(res).toEqual({ ok: true });
      expect(playerService.saveGameResult).toHaveBeenCalledWith(
        'u1',
        'Alice',
        4,
        3,
      );
    });
  });
});
