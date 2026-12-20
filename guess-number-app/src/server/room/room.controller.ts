import {
  Controller,
  Post,
  Param,
  Body,
  UseGuards,
  Req,
  ForbiddenException,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { assertValidId } from '../id-validation';
import { RoomService } from './room.service';

@Controller('rooms')
@UseGuards(JwtAuthGuard)
export class RoomController {
  constructor(private roomService: RoomService) {}

  private assertNotGuest(req: any): { uid: string; displayName: string } {
    if (req.user?.isGuest) {
      throw new ForbiddenException('Guests cannot access multiplayer rooms');
    }
    return {
      uid: req.user.uid,
      displayName: req.user.displayName,
    };
  }

  @Post()
  async createRoom(@Req() req: any, @Body() body: { name: string }) {
    const { uid, displayName } = this.assertNotGuest(req);
    return this.roomService.createRoom(uid, displayName, body?.name);
  }

  @Post(':id/join')
  async joinRoom(@Req() req: any, @Param('id') roomId: string) {
    const { uid, displayName } = this.assertNotGuest(req);
    assertValidId(roomId);
    return this.roomService.joinRoom(uid, displayName, roomId);
  }

  @Post(':id/leave')
  async leaveRoom(@Req() req: any, @Param('id') roomId: string) {
    const { uid } = this.assertNotGuest(req);
    assertValidId(roomId);
    const { deleted } = await this.roomService.leaveRoom(uid, roomId);
    return { ok: true, deleted };
  }

  @Post(':id/start')
  async startGame(
    @Req() req: any,
    @Param('id') roomId: string,
    @Body() body: { length: number },
  ) {
    const { uid } = this.assertNotGuest(req);
    assertValidId(roomId);
    return this.roomService.startGame(uid, roomId, Number(body?.length));
  }

  @Post(':id/guess')
  async makeGuess(
    @Req() req: any,
    @Param('id') roomId: string,
    @Body() body: { guess: string },
  ) {
    const { uid } = this.assertNotGuest(req);
    assertValidId(roomId);
    const { room } = await this.roomService.makeGuess(uid, roomId, body?.guess);
    return room;
  }

  @Post(':id/restart')
  async restartGame(
    @Req() req: any,
    @Param('id') roomId: string,
    @Body() body: { length: number },
  ) {
    const { uid } = this.assertNotGuest(req);
    assertValidId(roomId);
    return this.roomService.restartGame(uid, roomId, Number(body?.length));
  }

  @Post(':id/timeout')
  async handleTimeout(@Req() req: any, @Param('id') roomId: string) {
    const { uid } = this.assertNotGuest(req);
    assertValidId(roomId);
    return this.roomService.handleTimeout(uid, roomId);
  }

  @Post(':id/heartbeat')
  async heartbeat(@Req() req: any, @Param('id') roomId: string) {
    const { uid } = this.assertNotGuest(req);
    assertValidId(roomId);
    const { deleted, room } = await this.roomService.heartbeat(uid, roomId);
    if (deleted) {
      return { ok: true, deleted: true };
    }
    return { ok: true, deleted: false, room };
  }
}
