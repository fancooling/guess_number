import {
  Controller,
  Post,
  Body,
  BadRequestException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { LoginResponse } from '../../common/types/auth';

@Controller('auth')
export class AuthController {
  constructor(private authService: AuthService) {}

  @Post('google')
  async loginWithGoogle(@Body() body?: { idToken?: unknown }): Promise<LoginResponse> {
    const idToken = body?.idToken;
    if (typeof idToken !== 'string' || idToken.length === 0) {
      throw new BadRequestException('Missing or invalid idToken');
    }
    try {
      return await this.authService.loginWithGoogle(idToken);
    } catch (e: any) {
      if (e instanceof UnauthorizedException) {
        throw e;
      }
      const code =
        typeof e?.code === 'string'
          ? e.code
          : typeof e?.errorInfo?.code === 'string'
            ? e.errorInfo.code
            : '';
      if (code.startsWith('auth/')) {
        console.error('Google auth error:', code, e.message);
        throw new UnauthorizedException('Invalid Google token');
      }
      throw e;
    }
  }

  @Post('guest')
  async loginAsGuest(): Promise<LoginResponse> {
    return this.authService.loginAsGuest();
  }
}
