import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  Body,
  UseGuards,
  Req,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { PlayerService } from './player.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { assertValidId } from '../id-validation';

@Controller('players')
export class PlayerController {
  constructor(private playerService: PlayerService) {}

  @Get('leaderboard')
  async getLeaderboard() {
    return this.playerService.getLeaderboard();
  }

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  async getProfile(@Req() req: any) {
    if (req.user.isGuest) {
      throw new ForbiddenException('Guests do not have a profile');
    }
    const { uid } = req.user;
    const stats = await this.playerService.getPlayerStats(uid);
    if (!stats) throw new NotFoundException('Player not found');
    return {
      displayName: stats.displayName,
      joinLeaderboard: stats.joinLeaderboard,
    };
  }

  @Post('profile')
  @UseGuards(JwtAuthGuard)
  async updateProfile(
    @Req() req: any,
    @Body() body: { displayName: string; joinLeaderboard: boolean },
  ) {
    if (req.user.isGuest) {
      throw new ForbiddenException('Guests cannot update profile');
    }
    if (typeof body?.displayName !== 'string') {
      throw new BadRequestException('Display name must be a string');
    }
    const { uid } = req.user;
    const name = body.displayName.trim();
    if (!name || name.length > 20) {
      throw new BadRequestException('Display name must be 1-20 characters');
    }
    if (typeof body?.joinLeaderboard !== 'boolean') {
      throw new BadRequestException('joinLeaderboard must be a boolean');
    }
    const joinLeaderboard = body.joinLeaderboard;
    await this.playerService.updateProfile(uid, {
      displayName: name,
      joinLeaderboard,
    });
    return { ok: true, displayName: name, joinLeaderboard };
  }

  @Get(':uid')
  async getPlayerStats(@Param('uid') uid: string) {
    assertValidId(uid);
    const stats = await this.playerService.getPlayerStats(uid);
    if (!stats) throw new NotFoundException('Player not found');
    return stats;
  }

  @Delete('account')
  @UseGuards(JwtAuthGuard)
  async deleteAccount(@Req() req: any) {
    if (req.user.isGuest) {
      throw new ForbiddenException('Guests cannot delete account');
    }
    const { uid } = req.user;
    await this.playerService.deleteAccount(uid);
    return { ok: true };
  }

  @Post('game-result')
  @UseGuards(JwtAuthGuard)
  async saveGameResult(
    @Req() req: any,
    @Body() body: { length: number; guessCount: number },
  ) {
    if (req.user.isGuest) {
      throw new ForbiddenException('Guests cannot save game results');
    }
    const { uid, displayName } = req.user;
    if (
      typeof body?.length !== 'number' ||
      !Number.isInteger(body.length) ||
      body.length < 1 ||
      body.length > 10 ||
      typeof body?.guessCount !== 'number' ||
      !Number.isInteger(body.guessCount) ||
      body.guessCount < 1
    ) {
      throw new BadRequestException('Invalid length or guessCount');
    }
    await this.playerService.saveGameResult(
      uid,
      displayName,
      body.length,
      body.guessCount,
    );
    return { ok: true };
  }
}
