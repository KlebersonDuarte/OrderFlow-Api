import {
  Body as RequestBody,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { LoginDto, RegisterDto } from './auth.dto';
import { AuthService } from './auth.service';
import { AuthRateGuard } from './auth-rate.guard';
import { SessionGuard, type AuthenticatedRequest } from './session.guard';

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Post('register')
  @UseGuards(AuthRateGuard)
  register(@RequestBody() input: RegisterDto) {
    return this.auth.register(input);
  }

  @Post('login')
  @UseGuards(AuthRateGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  login(@RequestBody() input: LoginDto) {
    return this.auth.login(input);
  }

  @Get('me')
  @ApiBearerAuth()
  @UseGuards(SessionGuard)
  @Header('Cache-Control', 'no-store')
  me(@Req() request: AuthenticatedRequest) {
    return request.user;
  }

  @Post('logout')
  @ApiBearerAuth()
  @UseGuards(SessionGuard)
  @HttpCode(204)
  async logout(@Req() request: AuthenticatedRequest) {
    await this.auth.logout(request.sessionToken);
  }
}
