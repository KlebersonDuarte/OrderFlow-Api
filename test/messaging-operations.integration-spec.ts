import { type INestApplication, Logger } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { configureHttp } from '../src/configure-http';
import { PrismaService } from '../src/database/prisma.service';
import { NOTIFICATIONS_QUEUE } from '../src/modules/messaging/messaging.constants';
import type { OrderNotificationJob } from '../src/modules/messaging/messaging.service';
import { OutboxDispatcherService } from '../src/modules/messaging/outbox-dispatcher.service';
import { MessagingOperationsService } from '../src/modules/messaging/messaging-operations.service';
import { createTestAccount, type TestAccount } from './helpers/test-account';

vi.hoisted(() => {
  vi.stubEnv('OUTBOX_DISPATCHER_ENABLED', 'false');
  vi.stubEnv('MESSAGING_MONITOR_INTERVAL_MS', '0');
  vi.stubEnv('MESSAGING_STALE_AFTER_MS', '60000');
});

describe('Messaging operations (HTTP integration)', () => {
  const path = '/api/admin/messaging';
  const eventIds: string[] = [];
  let app: INestApplication;
  let prisma: PrismaService;
  let queue: Queue<OrderNotificationJob>;
  let admin: TestAccount;
  let customer: TestAccount;
  const api = () => request(app.getHttpServer());
  const get = (suffix = '') =>
    api()
      .get(path + suffix)
      .set('Authorization', admin.authorization);
  const retry = (suffix: string) =>
    api()
      .post(path + suffix)
      .set('Authorization', admin.authorization);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    configureHttp(app);
    await app.init();
    prisma = app.get(PrismaService);
    queue = app.get(getQueueToken(NOTIFICATIONS_QUEUE));
    admin = await createTestAccount(app, 'ADMIN');
    customer = await createTestAccount(app);
  });

  afterAll(async () => {
    try {
      for (const id of eventIds) {
        const job = await queue.getJob('outbox-' + id);
        if (job) await job.remove();
      }
      if (customer) {
        await prisma.notification.deleteMany({ where: { userId: customer.id } });
        await prisma.outboxEvent.deleteMany({ where: { id: { in: eventIds } } });
        await prisma.order.deleteMany({ where: { userId: customer.id } });
        await customer.close();
      }
      await admin?.close();
    } finally {
      vi.unstubAllEnvs();
      await app?.close();
    }
  });

  async function event(status: 'FAILED' | 'PUBLISHED' | 'PROCESSING') {
    const orderId = randomUUID();
    const payload = { userId: customer.id, orderId };
    const row = await prisma.outboxEvent.create({
      data: {
        aggregateId: orderId,
        aggregateType: 'order',
        eventType: 'ORDER_CREATED',
        payload,
        status,
        publishedAt: status === 'PUBLISHED' ? new Date(0) : null,
        attempts: status === 'FAILED' ? 8 : 1,
        lockedAt: status === 'PROCESSING' ? new Date(0) : null,
        lastError: status === 'FAILED' ? 'private details' : null,
      },
    });
    eventIds.push(row.id);
    return { id: row.id, payload };
  }

  async function createOrder(id: string) {
    await prisma.order.create({ data: { id, userId: customer.id, code: 'OF-' + id.slice(0, 16) } });
  }

  async function waitForState(id: string, state: 'completed' | 'failed') {
    await vi.waitFor(
      async () => {
        const job = await queue.getJob('outbox-' + id);
        expect(await job?.getState()).toBe(state);
      },
      { timeout: 10000, interval: 50 },
    );
  }

  it('requires an active admin session for every operation', async () => {
    for (const suffix of ['', '/outbox/failed', '/notifications/failed']) {
      await api()
        .get(path + suffix)
        .expect(401);
      await api()
        .get(path + suffix)
        .set('Authorization', customer.authorization)
        .expect(403);
    }
    for (const stage of ['outbox', 'notifications']) {
      const url = path + '/' + stage + '/' + randomUUID() + '/retry';
      await api().post(url).expect(401);
      await api().post(url).set('Authorization', customer.authorization).expect(403);
    }
  });

  it('rejects invalid page sizes and unknown or malformed identifiers', async () => {
    for (const stage of ['outbox', 'notifications']) {
      await get('/' + stage + '/failed?pageSize=101').expect(400);
      await retry('/' + stage + '/invalid/retry').expect(400);
      await retry('/' + stage + '/' + randomUUID() + '/retry').expect(404);
    }
  });

  it('reschedules a failed publication just once and delivers the original event', async () => {
    const { id, payload } = await event('FAILED');
    await createOrder(payload.orderId);
    const overview = await get().expect('Cache-Control', 'no-store').expect(200);
    expect(overview.body.outbox.failed).toBeGreaterThanOrEqual(1);
    expect(overview.body.alerts).toContain('OUTBOX_FAILED');
    const failures = await get('/outbox/failed?pageSize=100').expect(200);
    expect(failures.body).toContainEqual({ id, attempts: 8, updatedAt: expect.any(String) });
    expect(JSON.stringify(failures.body)).not.toContain('private details');
    const url = '/outbox/' + id + '/retry';
    const responses = await Promise.all([retry(url), retry(url)]);
    expect(responses.map((r) => r.status).sort()).toEqual([202, 409]);
    const row = await prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      lockedAt: null,
      lastError: null,
      payload,
    });
    expect((await get()).body.outbox.oldestReadyAt).toBeTruthy();
    await app.get(OutboxDispatcherService).dispatchPendingEvents();
    await waitForState(id, 'completed');
    await retry(url).expect(409);
    expect(await prisma.notification.count({ where: { sourceEventId: id } })).toBe(1);
  });

  it('recovers a failed worker job after its missing order is restored', async () => {
    const { id, payload } = await event('PUBLISHED');
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementationOnce(() => undefined);
    const logs = vi.spyOn(Logger.prototype, 'log');
    await queue.add(
      'order.created',
      { eventId: id, eventType: 'ORDER_CREATED', ...payload },
      { jobId: 'outbox-' + id, attempts: 1 },
    );
    await waitForState(id, 'failed');
    expect(errors).toHaveBeenCalledWith({
      event: 'notification.attempt_failed',
      eventId: id,
      attempts: 1,
    });
    errors.mockRestore();
    const overview = await get().expect(200);
    expect(overview.body.notifications.paused).toBe(false);
    expect(overview.body.notifications.counts.failed).toBeGreaterThanOrEqual(1);
    expect(overview.body.alerts).toEqual(
      expect.arrayContaining(['NOTIFICATION_FAILED', 'DELIVERY_OVERDUE']),
    );
    expect(await app.get(MessagingOperationsService).recoverMissingJobs(new Date())).toBe(0);
    const failures = await get('/notifications/failed')
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(failures.body).toContainEqual({
      eventId: id,
      attempts: 1,
      finishedAt: expect.any(String),
    });
    expect(JSON.stringify(failures.body)).not.toContain(payload.orderId);
    await createOrder(payload.orderId);
    const url = '/notifications/' + id + '/retry';
    const responses = await Promise.all([retry(url), retry(url)]);
    expect(responses.map((r) => r.status).sort()).toEqual([202, 409]);
    await waitForState(id, 'completed');
    expect(logs).toHaveBeenCalledWith({
      event: 'notification.retry_requested',
      eventId: id,
      actorId: admin.id,
    });
    logs.mockRestore();
    await retry(url).expect(409);
    expect(await prisma.notification.count({ where: { sourceEventId: id } })).toBe(1);
    expect((await prisma.outboxEvent.findUniqueOrThrow({ where: { id } })).status).toBe(
      'PUBLISHED',
    );
    expect((await get('/notifications/failed')).body).not.toContainEqual(
      expect.objectContaining({ eventId: id }),
    );
  });

  it('recovers a lost job only once, respecting the grace period and existing deliveries', async () => {
    const operations = app.get(MessagingOperationsService);
    const { id, payload } = await event('PUBLISHED');
    await createOrder(payload.orderId);
    const now = new Date();
    await prisma.outboxEvent.update({ where: { id }, data: { publishedAt: now } });
    expect(await operations.recoverMissingJobs(now)).toBe(0);
    const later = new Date(now.getTime() + 61000);
    const counts = await Promise.all([
      operations.recoverMissingJobs(later),
      operations.recoverMissingJobs(later),
    ]);
    expect(counts.sort()).toEqual([0, 1]);
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'PENDING',
      attempts: 0,
      publishedAt: null,
      payload,
    });
    await app.get(OutboxDispatcherService).dispatchPendingEvents();
    await waitForState(id, 'completed');
    await (await queue.getJob('outbox-' + id))!.remove();
    expect(await operations.recoverMissingJobs(new Date(Date.now() + 61000))).toBe(0);
    expect(await prisma.notification.count({ where: { sourceEventId: id } })).toBe(1);
  });

  it('preserves delayed jobs and never treats an unavailable queue as empty', async () => {
    const { id, payload } = await event('PUBLISHED');
    const operations = app.get(MessagingOperationsService);
    await queue.add(
      'order.created',
      { eventId: id, eventType: 'ORDER_CREATED', ...payload },
      { jobId: 'outbox-' + id, delay: 600000 },
    );
    const unavailable = vi.spyOn(queue, 'getJob').mockRejectedValueOnce(new Error('unavailable'));
    await expect(operations.recoverMissingJobs(new Date())).rejects.toThrow('unavailable');
    unavailable.mockRestore();
    expect(await operations.recoverMissingJobs(new Date())).toBe(0);
    expect((await prisma.outboxEvent.findUniqueOrThrow({ where: { id } })).status).toBe(
      'PUBLISHED',
    );
  });

  it('reports expired leases but leaves recovery to the dispatcher', async () => {
    const { id } = await event('PROCESSING');
    const { body } = await get().expect(200);
    expect(body.outbox.expiredLeases).toBeGreaterThanOrEqual(1);
    expect(body.alerts).toContain('LEASE_EXPIRED');
    await retry('/outbox/' + id + '/retry').expect(409);
  });
});
