import { INestApplication } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { Job, Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/database/prisma.service';
import {
  NOTIFICATIONS_QUEUE,
} from '../src/modules/messaging/messaging.constants';
import {
  MessagingService,
  OrderNotificationJob,
} from '../src/modules/messaging/messaging.service';
import { setTimeout as delay } from 'node:timers/promises';

const JOB_TIMEOUT_MS = 15_000;

async function waitForCompletedJob(
  queue: Queue<OrderNotificationJob>,
  jobId: string,
): Promise<Job<OrderNotificationJob>> {
  const deadline = Date.now() + JOB_TIMEOUT_MS;

  while (Date.now() < deadline) {
    const job = await queue.getJob(jobId);

    if (job) {
      const state = await job.getState();
      if (state === 'completed') {
        return job;
      }
      if (state === 'failed') {
        throw new Error(`Notification job ${jobId} failed: ${job.failedReason}`);
      }
    }

    await delay(50);
  }

  throw new Error(`Notification job ${jobId} did not complete within ${JOB_TIMEOUT_MS}ms`);
}

describe('Notification worker (integration)', () => {
  let app: INestApplication | undefined;
  let prisma: PrismaService | undefined;
  let queue: Queue<OrderNotificationJob> | undefined;
  let messagingService: MessagingService | undefined;
  let userId: string | undefined;
  let orderId: string | undefined;
  let eventId: string | undefined;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();

    prisma = app.get(PrismaService);
    queue = app.get<Queue<OrderNotificationJob>>(getQueueToken(NOTIFICATIONS_QUEUE));
    messagingService = app.get(MessagingService);
  }, 30_000);

  afterAll(async () => {
    if (eventId && queue && prisma) {
      const job = await queue.getJob(`outbox-${eventId}`).catch(() => undefined);
      if (job) {
        const state = await job.getState().catch(() => 'unknown');
        if (state !== 'active') {
          await job.remove().catch(() => undefined);
        }
      }

      await prisma.notification.deleteMany({
        where: { sourceEventId: eventId },
      }).catch(() => undefined);
      await prisma.outboxEvent.deleteMany({
        where: { id: eventId },
      }).catch(() => undefined);
    }

    if (orderId && prisma) {
      await prisma.order.deleteMany({ where: { id: orderId } }).catch(() => undefined);
    }
    if (userId && prisma) {
      await prisma.user.deleteMany({ where: { id: userId } }).catch(() => undefined);
    }

    if (app) {
      await app.close();
    }
  }, 30_000);

  it('processes a queued event and remains idempotent when the same event is delivered again', async () => {
    const database = prisma!;
    const workerQueue = queue!;
    const producer = messagingService!;
    const unique = randomUUID();
    const user = await database.user.create({
      data: {
        name: 'OrderFlow Integration Test',
        email: `orderflow-worker-${unique}@example.test`,
        passwordHash: 'integration-test-hash',
      },
      select: { id: true },
    });
    userId = user.id;

    const order = await database.order.create({
      data: {
        code: `OF-${unique.slice(0, 8)}`,
        userId: user.id,
        description: 'Notification worker integration test',
      },
      select: { id: true },
    });
    orderId = order.id;

    const event = await database.outboxEvent.create({
      data: {
        aggregateType: 'Order',
        aggregateId: order.id,
        eventType: 'ORDER_CREATED',
        payload: {
          userId: user.id,
          orderId: order.id,
        },
      },
      select: { id: true },
    });
    eventId = event.id;

    const jobPayload: OrderNotificationJob = {
      eventId: event.id,
      eventType: 'ORDER_CREATED',
      userId: user.id,
      orderId: order.id,
    };
    const jobId = `outbox-${event.id}`;

    await producer.publishOutboxEvent({
      id: event.id,
      eventType: 'ORDER_CREATED',
      payload: jobPayload,
    });

    await waitForCompletedJob(workerQueue, jobId);

    const firstNotification = await database.notification.findUnique({
      where: { sourceEventId: event.id },
    });
    expect(firstNotification).not.toBeNull();
    expect(firstNotification?.userId).toBe(user.id);
    expect(firstNotification?.orderId).toBe(order.id);
    expect(firstNotification?.type).toBe('ORDER_CREATED');

    const completedJob = await workerQueue.getJob(jobId);
    expect(completedJob).not.toBeNull();
    await completedJob!.remove();

    await producer.publishOutboxEvent({
      id: event.id,
      eventType: 'ORDER_CREATED',
      payload: jobPayload,
    });
    await waitForCompletedJob(workerQueue, jobId);

    const notificationCount = await database.notification.count({
      where: { sourceEventId: event.id },
    });
    expect(notificationCount).toBe(1);
  }, 30_000);
});
