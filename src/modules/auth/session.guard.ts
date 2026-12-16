import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { AuthService } from './auth.service';

export interface AuthenticatedRequest extends ExpressRequest {
  user: Awaited<ReturnType<AuthService['authenticate']>>;
  sessionToken: string;
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const match = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/i);
    if (!match) throw new UnauthorizedException();
    request.user = await this.auth.authenticate(match[1]);
    request.sessionToken = match[1];
    return true;
  }
}
