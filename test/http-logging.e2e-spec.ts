import { Controller, Logger, Post, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { configureHttp } from '../src/configure-http';

@Controller('example')
class SampleController {
  @Post(':id')
  create() {
    throw new Error('private-driver-details');
  }
}

describe('HTTP logging', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [SampleController] }).compile();
    app = moduleRef.createNestApplication();
    configureHttp(app);
    await app.init();
  });
  afterAll(async () => {
    await app.close();
  });

  it('correlates unexpected errors without logging request data or the exception', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const response = await request(app.getHttpServer())
      .post('/api/example/private-id?key=private-key')
      .set('Authorization', 'Bearer private-token')
      .set('X-Request-Id', 'private-value')
      .send({ password: 'private-password' })
      .expect(500);
    const requestId = response.headers['x-request-id'];
    expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    expect(warn).toHaveBeenCalledWith({
      event: 'http.completed',
      method: 'POST',
      route: '/api/example/:id',
      status: 500,
      durationMs: expect.any(Number),
      requestId,
    });
    expect(error).toHaveBeenCalledWith({ event: 'http.unhandled_error', requestId });
    expect(JSON.stringify([warn.mock.calls, error.mock.calls, response.body])).not.toContain(
      'private-',
    );
  });

  it('keeps unknown paths out of the log', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await request(app.getHttpServer()).get('/api/private-url').expect(404);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ route: 'unmatched', status: 404 }));
  });
});
