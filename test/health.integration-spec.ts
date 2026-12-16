import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/database/prisma.service';
import { HealthService } from '../src/health/health.service';
import { RedisService } from '../src/infrastructure/redis/redis.service';

describe('Health endpoint (integration)', () => {
  let app: INestApplication | undefined;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('detects a reachable database without application tables', async () => {
    if (!app) throw new Error('Nest application was not initialized');
    const redis = app.get(RedisService);
    await app.get(PrismaService).$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL search_path TO pg_catalog`;
      const probe = new HealthService(tx as unknown as PrismaService, redis);
      expect(await probe.check()).toMatchObject({
        status: 'error',
        dependencies: { postgresql: 'down', redis: 'up' },
      });
    });
  });

  it('connects to real PostgreSQL and Redis instances', async () => {
    if (!app) {
      throw new Error('Nest application was not initialized');
    }

    await request(app.getHttpServer())
      .get('/api/health')
      .expect(200)
      .expect(({ body }) => {
        expect(body.status).toBe('ok');
        expect(body.dependencies).toEqual({ postgresql: 'up', redis: 'up' });
      });
  });
});
