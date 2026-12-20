import { NotFoundException } from '@nestjs/common';
import { PlayerService } from './player.service';
import { FirestoreService } from '../firestore/firestore.service';
import { RoomService } from '../room/room.service';

describe('PlayerService', () => {
  let service: PlayerService;
  let firestore: jest.Mocked<FirestoreService>;
  let roomService: jest.Mocked<RoomService>;
  let mockDocRef: {
    get: jest.Mock;
    set: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  let mockTx: {
    get: jest.Mock;
    set: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  let mockQuery: {
    where: jest.Mock;
    orderBy: jest.Mock;
    limit: jest.Mock;
    get: jest.Mock;
  };

  beforeEach(() => {
    mockDocRef = {
      get: jest.fn(),
      set: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
    };

    mockTx = {
      get: jest.fn(),
      set: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };

    mockQuery = {
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      get: jest.fn(),
    };

    firestore = {
      collection: jest.fn().mockReturnValue({
        doc: jest.fn().mockReturnValue(mockDocRef),
        where: (...args: any[]) => {
          mockQuery.where(...args);
          return mockQuery;
        },
      }),
      runTransaction: jest.fn().mockImplementation(async (fn) => fn(mockTx)),
    } as any;

    roomService = {
      leaveRoom: jest
        .fn()
        .mockResolvedValue({ room: null, deleted: false, roomId: null }),
    } as any;

    service = new PlayerService(firestore, roomService);
  });

  describe('saveGameResult', () => {
    it('creates new player record if not exists', async () => {
      mockTx.get.mockResolvedValue({ exists: false });

      await service.saveGameResult('uid1', 'Player1', 4, 5);

      expect(mockTx.set).toHaveBeenCalledWith(
        mockDocRef,
        expect.objectContaining({
          uid: 'uid1',
          displayName: 'Player1',
          totalWins: 1,
          roomWins: 0,
          joinLeaderboard: true,
          currentRoomId: null,
          stats: expect.objectContaining({
            4: { wins: 1, totalGuesses: 5 },
          }),
        }),
      );
    });

    it('updates existing player stats atomically', async () => {
      mockTx.get.mockResolvedValue({
        exists: true,
        data: () => ({
          displayName: 'Player1',
          joinLeaderboard: true,
          totalWins: 1,
          roomWins: 0,
          stats: {
            3: { wins: 0, totalGuesses: 0 },
            4: { wins: 1, totalGuesses: 3 },
            5: { wins: 0, totalGuesses: 0 },
          },
        }),
      });

      await service.saveGameResult('uid1', 'Player1', 4, 5);

      expect(mockTx.update).toHaveBeenCalledWith(mockDocRef, {
        stats: {
          3: { wins: 0, totalGuesses: 0 },
          4: { wins: 2, totalGuesses: 8 },
          5: { wins: 0, totalGuesses: 0 },
        },
        totalWins: 2,
        roomWins: 0,
      });
    });

    it('increments roomWins when isRoomWin is true', async () => {
      mockTx.get.mockResolvedValue({ exists: false });

      await service.saveGameResult('uid1', 'Player1', 4, 5, true);

      expect(mockTx.set).toHaveBeenCalledWith(
        mockDocRef,
        expect.objectContaining({
          roomWins: 1,
          totalWins: 1,
        }),
      );
    });

    it('skips saving if player opted out of leaderboard', async () => {
      mockTx.get.mockResolvedValue({
        exists: true,
        data: () => ({
          displayName: 'Player1',
          joinLeaderboard: false,
          totalWins: 0,
          roomWins: 0,
          stats: {},
        }),
      });

      await service.saveGameResult('uid1', 'Player1', 4, 5);

      expect(mockTx.update).not.toHaveBeenCalled();
      expect(mockTx.set).not.toHaveBeenCalled();
    });
  });

  describe('getPlayerStats', () => {
    it('returns null if player not found', async () => {
      mockDocRef.get.mockResolvedValue({ exists: false });

      const result = await service.getPlayerStats('uid1');
      expect(result).toBeNull();
    });

    it('returns player stats', async () => {
      mockDocRef.get.mockResolvedValue({
        exists: true,
        data: () => ({
          displayName: 'Player1',
          totalWins: 5,
          roomWins: 2,
          joinLeaderboard: true,
          stats: { 4: { wins: 5, totalGuesses: 20 } },
        }),
      });

      const result = await service.getPlayerStats('uid1');
      expect(result).toEqual({
        uid: 'uid1',
        displayName: 'Player1',
        totalWins: 5,
        roomWins: 2,
        joinLeaderboard: true,
        stats: { 4: { wins: 5, totalGuesses: 20 } },
      });
    });

    it('defaults joinLeaderboard to true when not set', async () => {
      mockDocRef.get.mockResolvedValue({
        exists: true,
        data: () => ({
          displayName: 'Player1',
          totalWins: 0,
          roomWins: 0,
          stats: {},
        }),
      });

      const result = await service.getPlayerStats('uid1');
      expect(result!.joinLeaderboard).toBe(true);
    });
  });

  describe('getLeaderboard', () => {
    it('queries opted-in players ordered by totalWins desc with limit 100', async () => {
      mockQuery.get.mockResolvedValue({
        docs: [
          {
            id: 'uid1',
            data: () => ({
              displayName: 'P1',
              totalWins: 10,
              roomWins: 3,
              joinLeaderboard: true,
              stats: { 4: { wins: 10, totalGuesses: 40 } },
            }),
          },
          {
            id: 'uid2',
            data: () => ({
              displayName: 'P2',
              totalWins: 5,
              roomWins: 1,
              joinLeaderboard: true,
              stats: {},
            }),
          },
        ],
      });

      const result = await service.getLeaderboard();

      expect(mockQuery.where).toHaveBeenCalledWith('joinLeaderboard', '==', true);
      expect(mockQuery.orderBy).toHaveBeenCalledWith('totalWins', 'desc');
      expect(mockQuery.limit).toHaveBeenCalledWith(100);
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        uid: 'uid1',
        displayName: 'P1',
        totalWins: 10,
        roomWins: 3,
        joinLeaderboard: true,
        stats: { 4: { wins: 10, totalGuesses: 40 } },
      });
    });
  });

  describe('updateProfile', () => {
    it('updates display name and joinLeaderboard when opted in', async () => {
      mockTx.get.mockResolvedValue({ exists: true });

      await service.updateProfile('uid1', {
        displayName: 'NewName',
        joinLeaderboard: true,
      });

      expect(mockTx.update).toHaveBeenCalledWith(mockDocRef, {
        displayName: 'NewName',
        joinLeaderboard: true,
      });
    });

    it('resets stats when opting out of leaderboard', async () => {
      mockTx.get.mockResolvedValue({ exists: true });

      await service.updateProfile('uid1', {
        displayName: 'Player1',
        joinLeaderboard: false,
      });

      expect(mockTx.update).toHaveBeenCalledWith(mockDocRef, {
        displayName: 'Player1',
        joinLeaderboard: false,
        totalWins: 0,
        roomWins: 0,
        stats: {
          3: { wins: 0, totalGuesses: 0 },
          4: { wins: 0, totalGuesses: 0 },
          5: { wins: 0, totalGuesses: 0 },
        },
      });
    });

    it('throws NotFoundException and does not create a skeleton doc when player does not exist', async () => {
      mockTx.get.mockResolvedValue({ exists: false });

      await expect(
        service.updateProfile('deleted-uid', {
          displayName: 'Ghost',
          joinLeaderboard: true,
        }),
      ).rejects.toThrow(NotFoundException);

      expect(mockTx.set).not.toHaveBeenCalled();
      expect(mockTx.update).not.toHaveBeenCalled();
    });
  });

  describe('deleteAccount', () => {
    it('leaves any active room before deleting the player document', async () => {
      const order: string[] = [];
      roomService.leaveRoom.mockImplementation(async () => {
        order.push('leaveRoom');
        return { room: null, deleted: false, roomId: 'room-1' };
      });
      mockDocRef.delete.mockImplementation(async () => {
        order.push('deleteDoc');
      });

      await service.deleteAccount('uid1');

      expect(roomService.leaveRoom).toHaveBeenCalledWith('uid1');
      expect(mockDocRef.delete).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['leaveRoom', 'deleteDoc']);
    });
  });

  describe('getAverageGuesses', () => {
    it('returns average guesses for a length', () => {
      const stats = { 4: { wins: 4, totalGuesses: 20 } };
      expect(service.getAverageGuesses(stats, 4)).toBe(5);
    });

    it('returns null when no wins for length', () => {
      const stats = { 4: { wins: 0, totalGuesses: 0 } };
      expect(service.getAverageGuesses(stats, 4)).toBeNull();
    });

    it('returns null for missing length', () => {
      expect(service.getAverageGuesses({}, 4)).toBeNull();
    });

    it('rounds to one decimal place', () => {
      const stats = { 4: { wins: 3, totalGuesses: 10 } };
      expect(service.getAverageGuesses(stats, 4)).toBe(3.3);
    });
  });
});
