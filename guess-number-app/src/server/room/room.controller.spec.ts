import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RoomController } from './room.controller';
import { RoomService } from './room.service';

describe('RoomController', () => {
  let controller: RoomController;
  let roomService: jest.Mocked<RoomService>;
  const authReq = { user: { uid: 'u1', displayName: 'Alice', isGuest: false } };
  const guestReq = { user: { uid: 'guest_1', displayName: 'Guest', isGuest: true } };

  beforeEach(() => {
    roomService = {
      createRoom: jest.fn(),
      joinRoom: jest.fn(),
      leaveRoom: jest.fn().mockResolvedValue({ room: null, deleted: false, roomId: 'r1' }),
      startGame: jest.fn(),
      makeGuess: jest.fn().mockResolvedValue({ room: { id: 'r1' }, isWin: false }),
      restartGame: jest.fn(),
      handleTimeout: jest.fn(),
      heartbeat: jest.fn().mockResolvedValue({ room: { id: 'r1' }, deleted: false }),
    } as any;

    controller = new RoomController(roomService);
  });

  describe(':id route param validation', () => {
    const invalidIds = ['bad/id', 'bad%2Fid', '..', 'room/../secret', 'a.b', ''];

    it('rejects invalid room IDs with 400 BadRequestException on all :id routes without calling RoomService', async () => {
      for (const badId of invalidIds) {
        await expect(controller.joinRoom(authReq, badId)).rejects.toThrow(
          new BadRequestException('Invalid ID format'),
        );
        await expect(controller.leaveRoom(authReq, badId)).rejects.toThrow(
          new BadRequestException('Invalid ID format'),
        );
        await expect(
          controller.startGame(authReq, badId, { length: 4 }),
        ).rejects.toThrow(new BadRequestException('Invalid ID format'));
        await expect(
          controller.makeGuess(authReq, badId, { guess: '1234' }),
        ).rejects.toThrow(new BadRequestException('Invalid ID format'));
        await expect(
          controller.restartGame(authReq, badId, { length: 4 }),
        ).rejects.toThrow(new BadRequestException('Invalid ID format'));
        await expect(controller.handleTimeout(authReq, badId)).rejects.toThrow(
          new BadRequestException('Invalid ID format'),
        );
        await expect(controller.heartbeat(authReq, badId)).rejects.toThrow(
          new BadRequestException('Invalid ID format'),
        );
      }

      expect(roomService.joinRoom).not.toHaveBeenCalled();
      expect(roomService.leaveRoom).not.toHaveBeenCalled();
      expect(roomService.startGame).not.toHaveBeenCalled();
      expect(roomService.makeGuess).not.toHaveBeenCalled();
      expect(roomService.restartGame).not.toHaveBeenCalled();
      expect(roomService.handleTimeout).not.toHaveBeenCalled();
      expect(roomService.heartbeat).not.toHaveBeenCalled();
    });

    it('forwards valid alphanumeric/dash/underscore room IDs to RoomService', async () => {
      const validId = 'Room_123-abc';
      await controller.joinRoom(authReq, validId);
      expect(roomService.joinRoom).toHaveBeenCalledWith('u1', 'Alice', validId);
    });

    it('rejects guest users with ForbiddenException', async () => {
      await expect(controller.joinRoom(guestReq, 'valid_room-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(roomService.joinRoom).not.toHaveBeenCalled();
    });
  });
});
