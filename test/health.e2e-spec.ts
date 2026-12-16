import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HealthController } from '../src/health/health.controller';
import { HealthService, HealthCheckResult } from '../src/health/health.service';

describe('Health endpoint (e2e)', () => {
  let app: INestApplication | undefined;
  const healthService = { check: vi.fn<() => Promise<HealthCheckResult>>() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: HealthService, useValue: healthService }],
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

  it('serves uncached liveness independently of readiness', async () => {
    if (!app) throw new Error('Nest application was not initialized');
    const calls = healthService.check.mock.calls.length;
    await request(app.getHttpServer())
      .get('/api/health/live')
      .expect('Cache-Control', 'no-store')
      .expect(200, { status: 'ok' });
    expect(healthService.check).toHaveBeenCalledTimes(calls);
  });

  it('returns HTTP 200 when all dependencies are healthy', async () => {
    healthService.check.mockResolvedValueOnce({
      status: 'ok',
      timestamp: new Date().toISOString(),
      dependencies: { postgresql: 'up', redis: 'up' },
    });

    if (!app) {
      throw new Error('Nest application was not initialized');
    }

    await request(app.getHttpServer())
      .get('/api/health')
      .expect('Cache-Control', 'no-store')
      .expect(200)
      .expect(({ body }) => {
        expect(body.status).toBe('ok');
        expect(body.dependencies).toEqual({ postgresql: 'up', redis: 'up' });
      });
  });

  it('returns HTTP 503 when a dependency is unavailable', async () => {
    healthService.check.mockResolvedValueOnce({
      status: 'error',
      timestamp: new Date().toISOString(),
      dependencies: { postgresql: 'down', redis: 'up' },
    });

    if (!app) {
      throw new Error('Nest application was not initialized');
    }

    await request(app.getHttpServer())
      .get('/api/health')
      .expect(503)
      .expect(({ body }) => {
        expect(body.status).toBe('error');
        expect(body.dependencies.postgresql).toBe('down');
      });
  });
});
