import { Module } from '@nestjs/common';
import { FirestoreModule } from './firestore/firestore.module';
import { AuthModule } from './auth/auth.module';
import { PlayerModule } from './player/player.module';
import { GameModule } from './game/game.module';
import { RoomModule } from './room/room.module';
import { HealthController } from './health.controller';

@Module({
  imports: [
    FirestoreModule,
    AuthModule,
    PlayerModule,
    GameModule,
    RoomModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
