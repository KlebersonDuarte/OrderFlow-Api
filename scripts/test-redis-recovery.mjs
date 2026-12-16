import assert from 'node:assert/strict';
import console from 'node:console';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { getQueueToken } from '@nestjs/bullmq';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { AppModule } from '../dist/app.module.js';
import { configureHttp } from '../dist/configure-http.js';
import { PrismaService } from '../dist/database/prisma.service.js';
import { NOTIFICATIONS_QUEUE } from '../dist/modules/messaging/messaging.constants.js';

const count = 26;
const phase = process.argv[2];
assert(['seed', 'recover'].includes(phase));
assert.equal(process.env.NODE_ENV, 'test');
assert.match(
  process.env.DATABASE_URL,
  /^postgresql:\/\/orderflow_test:[a-f0-9-]+@127\.0\.0\.1:\d+\/orderflow_test\?schema=public$/,
);
assert.match(process.env.REDIS_URL, /^redis:\/\/127\.0\.0\.1:\d+$/);

async function waitFor(condition) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(100);
  }
  throw new Error('Redis recovery drill timed out during ' + phase);
}

const events = [];
function record(message) {
  if (message?.event?.startsWith('messaging.')) events.push(message);
}
const app = await NestFactory.create(AppModule, {
  logger: { log: record, warn: record, error: record },
  abortOnError: false,
});
try {
  configureHttp(app);
  await app.init();
  const api = request(app.getHttpServer());
  const db = app.get(PrismaService);
  const queue = app.get(getQueueToken(NOTIFICATIONS_QUEUE));
  const credentials = { email: 'redis-drill@example.test', password: process.env.DRILL_PASSWORD };
  if (phase === 'seed') {
    await queue.pause();
    await api
      .post('/api/auth/register')
      .send({ ...credentials, name: 'Delivery test' })
      .expect(201);
    const { body } = await api.post('/api/auth/login').send(credentials).expect(200);
    for (let i = 0; i < count; i++) {
      await api
        .post('/api/orders')
        .set('Authorization', 'Bearer ' + body.accessToken)
        .send({ items: [{ productCode: 'MOUSE', quantity: 1 }] })
        .expect(201);
    }
    await waitFor(
      async () => (await db.outboxEvent.count({ where: { status: 'PUBLISHED' } })) === count,
    );
    assert.equal(await db.notification.count(), 0);
    assert.equal(await queue.getWaitingCount(), count);
    console.log('Original Redis paused with', count, 'published jobs and zero deliveries');
  } else {
    assert.equal(await queue.isPaused(), false);
    await waitFor(
      async () =>
        (await db.notification.count()) === count &&
        events.some((e) => e.event === 'messaging.alert_resolved' && e.code === 'DELIVERY_OVERDUE'),
    );
    const batches = events.filter((e) => e.event === 'messaging.jobs_recovered');
    assert.equal(
      batches.reduce((sum, e) => sum + e.count, 0),
      count,
    );
    assert.equal(await db.notification.count(), count);
    assert.equal(
      await db.outboxEvent.count({ where: { status: 'PUBLISHED', notification: { isNot: null } } }),
      count,
    );
    const { body } = await api.post('/api/auth/login').send(credentials).expect(200);
    await api
      .get('/api/notifications/unread-count')
      .set('Authorization', 'Bearer ' + body.accessToken)
      .expect(200, { count });
    console.log(
      'PASS fresh Redis recovered',
      count,
      'deliveries in',
      batches.length,
      'batches and cleared the alert',
    );
  }
} finally {
  await app.close();
}
