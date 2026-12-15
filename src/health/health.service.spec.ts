import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';
import { HealthService } from './health.service';

describe('HealthService', () => {
  const prisma = {
    $queryRaw: vi.fn(),
  };
  const redis = {
    ping: vi.fn(),
  };
  let service: HealthService;

  beforeEach(() => {
    vi.resetAllMocks();
    prisma.$queryRaw.mockResolvedValue([{ result: 1 }]);
    redis.ping.mockResolvedValue('PONG');
    service = new HealthService(
      prisma as unknown as PrismaService,
      redis as unknown as RedisService,
    );
  });

  it('reports healthy when PostgreSQL and Redis are available', async () => {
    const result = await service.check();

    expect(result.status).toBe('ok');
    expect(result.dependencies).toEqual({ postgresql: 'up', redis: 'up' });
    expect(Number.isNaN(Date.parse(result.timestamp))).toBe(false);
  });

  it('reports an unhealthy status when PostgreSQL is unavailable', async () => {
    prisma.$queryRaw.mockRejectedValue(new Error('database unavailable'));

    const result = await service.check();

    expect(result.status).toBe('error');
    expect(result.dependencies).toEqual({ postgresql: 'down', redis: 'up' });
  });

  it('reports an unhealthy status when Redis is unavailable', async () => {
    redis.ping.mockRejectedValue(new Error('redis unavailable'));

    const result = await service.check();

    expect(result.status).toBe('error');
    expect(result.dependencies).toEqual({ postgresql: 'up', redis: 'down' });
  });
});
