import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { AuthRateGuard } from './auth-rate.guard';
import { SessionGuard } from './session.guard';

@Module({
  controllers: [AuthController],
  providers: [AuthService, SessionGuard, AuthRateGuard],
  exports: [AuthService, SessionGuard],
})
export class AuthModule {}
