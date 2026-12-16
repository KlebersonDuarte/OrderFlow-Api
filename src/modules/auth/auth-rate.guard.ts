import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request as ExpressRequest } from 'express';
import { RedisService } from '../../infrastructure/redis/redis.service';

@Injectable()
export class AuthRateGuard implements CanActivate {
  constructor(private readonly redis: RedisService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<ExpressRequest>();
    const address = createHash('sha256')
      .update(request.ip ?? 'unknown')
      .digest('hex');
    const key = `orderflow:auth:attempts:${context.getHandler().name}:${address}`;
    if ((await this.redis.incrementWindow(key, 60)) > 20) {
      throw new HttpException('Tente novamente em um minuto.', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
