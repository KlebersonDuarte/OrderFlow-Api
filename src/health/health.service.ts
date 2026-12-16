import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { RedisService } from '../infrastructure/redis/redis.service';

const PROBE_TIMEOUT_MS = 2_000;

// A timed-out operation may still be queued in the driver. Share its failed result
// until it finishes instead of adding more work to an unavailable dependency.
function boundedProbe(check: () => Promise<boolean>) {
  let pending: Promise<boolean> | undefined;
  return () => {
    if (pending) return pending;
    pending = new Promise<boolean>((resolve) => {
      const timer = globalThis.setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
      void Promise.resolve()
        .then(check)
        .catch(() => false)
        .then((ready) => {
          globalThis.clearTimeout(timer);
          pending = undefined;
          resolve(ready);
        });
    });
    return pending;
  };
}

export interface HealthCheckResult {
  status: 'ok' | 'error';
  timestamp: string;
  dependencies: {
    postgresql: 'up' | 'down';
    redis: 'up' | 'down';
  };
}

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  private readonly checkPostgres = boundedProbe(async () => {
    const [result] = await this.prisma.$queryRaw<{ ready: boolean }[]>`
      SELECT bool_and(to_regclass(name) IS NOT NULL) AS ready
      FROM unnest(ARRAY[
        'users', 'orders', 'order_items', 'order_requests',
        'order_status_history', 'notifications', 'outbox_events'
      ]) AS required_tables(name)
    `;
    return result?.ready === true;
  });

  private readonly checkRedis = boundedProbe(async () => (await this.redis.ping()) === 'PONG');

  async check(): Promise<HealthCheckResult> {
    const [databaseReady, redisReady] = await Promise.all([
      this.checkPostgres(),
      this.checkRedis(),
    ]);
    const postgresql = databaseReady ? 'up' : 'down';
    const redis = redisReady ? 'up' : 'down';

    return {
      status: postgresql === 'up' && redis === 'up' ? 'ok' : 'error',
      timestamp: new Date().toISOString(),
      dependencies: {
        postgresql,
        redis,
      },
    };
  }
}
