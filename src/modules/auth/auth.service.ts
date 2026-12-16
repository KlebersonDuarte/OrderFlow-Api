import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../../database/prisma.service';
import { RedisService } from '../../infrastructure/redis/redis.service';
import { LoginDto, RegisterDto } from './auth.dto';
import { hashPassword, verifyPassword } from './password';

const SESSION_SECONDS = 3600;
const profile = { id: true, name: true, email: true, role: true } as const;

function sessionKey(token: string) {
  return 'orderflow:session:' + createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async register({ name, email, password }: RegisterDto) {
    const passwordHash = await hashPassword(password);
    try {
      return await this.prisma.user.create({
        data: { name, email, passwordHash, role: 'USER' },
        select: profile,
      });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'P2002') {
        throw new ConflictException('Não foi possível cadastrar este e-mail.');
      }
      throw error;
    }
  }

  async login({ email, password }: LoginDto) {
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, isActive: true, passwordHash: true },
    });
    const valid = await verifyPassword(password, user?.passwordHash);
    if (!valid || !user?.isActive) {
      throw new UnauthorizedException('E-mail ou senha inválidos.');
    }
    const accessToken = randomBytes(32).toString('hex');
    await this.redis.set(sessionKey(accessToken), user.id, SESSION_SECONDS);
    return { accessToken, tokenType: 'Bearer', expiresIn: SESSION_SECONDS };
  }

  async authenticate(token: string) {
    const key = sessionKey(token);
    const id = await this.redis.get(key);
    if (!id) throw new UnauthorizedException();

    const user = await this.prisma.user.findUnique({
      where: { id, isActive: true },
      select: profile,
    });
    if (!user) {
      await this.redis.delete(key);
      throw new UnauthorizedException();
    }
    return user;
  }

  logout(token: string) {
    return this.redis.delete(sessionKey(token));
  }
}
