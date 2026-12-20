import { Module } from '@nestjs/common';
import { JwtModule, JwtModuleOptions } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { FirebaseAuthAdminService } from './firebase-auth-admin.service';
import { JwtAuthGuard } from './jwt-auth.guard';

export function createJwtModuleOptions(): JwtModuleOptions {
  const secret = process.env['JWT_SECRET']?.trim();
  if (!secret) {
    throw new Error('JWT_SECRET environment variable is required');
  }
  return {
    secret,
    signOptions: { expiresIn: '7d' },
  };
}

@Module({
  imports: [
    JwtModule.registerAsync({
      useFactory: createJwtModuleOptions,
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, FirebaseAuthAdminService, JwtAuthGuard],
  exports: [AuthService, FirebaseAuthAdminService, JwtModule, JwtAuthGuard],
})
export class AuthModule {}
