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
    prisma.$queryRaw.mockResolvedValue([{ ready: true }]);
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

  it('rejects an incomplete database and an unexpected Redis reply', async () => {
    prisma.$queryRaw.mockResolvedValue([{ ready: false }]);
    redis.ping.mockResolvedValue('unexpected');
    expect(await service.check()).toMatchObject({
      status: 'error',
      dependencies: { postgresql: 'down', redis: 'down' },
    });
  });

  it('bounds wait time, shares stuck probes and recovers once the operation completes', async () => {
    vi.useFakeTimers();
    try {
      let finish!: (value: string) => void;
      redis.ping.mockReturnValueOnce(
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
      );
      const first = service.check();
      const second = service.check();
      await vi.advanceTimersByTimeAsync(2000);
      const results = await Promise.all([first, second, service.check()]);
      for (const result of results) {
        expect(result.dependencies).toEqual({ postgresql: 'up', redis: 'down' });
      }
      expect(redis.ping).toHaveBeenCalledOnce();
      finish('PONG');
      await vi.advanceTimersByTimeAsync(0);
      expect((await service.check()).status).toBe('ok');
      expect(redis.ping).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
