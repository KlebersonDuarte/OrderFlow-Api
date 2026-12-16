import { INestApplication } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/database/prisma.service';
import { NOTIFICATIONS_QUEUE } from '../src/modules/messaging/messaging.constants';
import { MessagingService, OrderNotificationJob } from '../src/modules/messaging/messaging.service';
import { OutboxDispatcherService } from '../src/modules/messaging/outbox-dispatcher.service';
import { OutboxService } from '../src/modules/messaging/outbox.service';
import { CreateOrderService } from '../src/modules/orders/create-order.service';

vi.hoisted(() => vi.stubEnv('OUTBOX_DISPATCHER_ENABLED', 'false'));

const input = {
  description: 'Periféricos',
  items: [
    { productName: 'Teclado', quantity: 2, unitPrice: '120.50' },
    { productName: 'Mouse', quantity: 1, unitPrice: '59.90' },
  ],
};

describe('Order creation (integration)', () => {
  const userId = randomUUID();
  let app: INestApplication;
  let prisma: PrismaService;
  let queue: Queue<OrderNotificationJob>;
  let service: CreateOrderService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = app.get(PrismaService);
    queue = app.get(getQueueToken(NOTIFICATIONS_QUEUE));
    service = app.get(CreateOrderService);
    await prisma.user.create({
      data: {
        id: userId,
        name: 'Order creation test',
        email: `orders-${userId}@example.test`,
        passwordHash: 'integration-test-hash',
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const where = { payload: { path: ['userId'], equals: userId } };
    const events = await prisma.outboxEvent.findMany({ where, select: { id: true } });
    for (const event of events) {
      const job = await queue.getJob(`outbox-${event.id}`);
      await job?.remove();
    }
    await prisma.notification.deleteMany({ where: { userId } });
    await prisma.outboxEvent.deleteMany({ where });
    await prisma.order.deleteMany({ where: { userId } });
  });

  afterAll(async () => {
    try {
      await prisma?.user.deleteMany({ where: { id: userId } });
    } finally {
      vi.unstubAllEnvs();
      await app?.close();
    }
  });

  it('commits the order and event, then delivers exactly one notification on replay', async () => {
    const order = await service.execute(userId, input);
    const persisted = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { items: { orderBy: { productName: 'asc' } } },
    });
    expect(persisted).toMatchObject({ status: 'PENDING', userId, description: input.description });
    expect(persisted.totalAmount.toFixed(2)).toBe('300.90');
    expect(
      persisted.items.map(({ productName, quantity, unitPrice }) => ({
        productName,
        quantity,
        unitPrice: unitPrice.toFixed(2),
      })),
    ).toEqual([input.items[1], input.items[0]]);

    const events = await prisma.outboxEvent.findMany({ where: { aggregateId: order.id } });
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      aggregateType: 'order',
      eventType: 'ORDER_CREATED',
      status: 'PENDING',
      payload: { userId, orderId: order.id },
    });
    const jobId = `outbox-${event.id}`;
    expect(await queue.getJob(jobId)).toBeUndefined();
    await app.get(OutboxDispatcherService).dispatchPendingEvents();
    const published = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(published.status).toBe('PUBLISHED');

    const job = await queue.getJob(jobId);
    if (!job) throw new Error('Missing notification job');
    await vi.waitFor(async () => expect(await job.getState()).toBe('completed'), {
      timeout: 10_000,
    });
    const notification = await prisma.notification.findUniqueOrThrow({
      where: { sourceEventId: event.id },
    });
    expect(notification).toMatchObject({ userId, orderId: order.id, type: 'ORDER_CREATED' });

    // Remove the completed job so BullMQ actually delivers the same event again.
    await job.remove();
    const replay = await app.get(MessagingService).publishOutboxEvent(event);
    await vi.waitFor(async () => expect(await replay.getState()).toBe('completed'), {
      timeout: 10_000,
    });
    expect(await prisma.notification.findMany({ where: { orderId: order.id } })).toEqual([
      notification,
    ]);
  });

  it.each(['during', 'after'])('rolls back on failure %s event insertion', async (stage) => {
    const outbox = app.get(OutboxService);
    const append = outbox.append.bind(outbox);
    let orderId: string | undefined;
    vi.spyOn(outbox, 'append').mockImplementationOnce(async (transaction, event) => {
      orderId = event.aggregateId;
      expect(await transaction.orderItem.count({ where: { orderId } })).toBe(2);
      if (stage === 'during') {
        // Exceed the actual PostgreSQL varchar(80) constraint.
        return append(transaction, { ...event, aggregateType: 'x'.repeat(81) });
      }
      await append(transaction, event);
      throw new Error('Failure before commit');
    });

    const result = service.execute(userId, input);
    if (stage === 'during') {
      await expect(result).rejects.toMatchObject({ code: 'P2000' });
    } else {
      await expect(result).rejects.toThrow('Failure before commit');
    }
    expect(orderId).toBeDefined();
    expect(await prisma.order.count({ where: { userId } })).toBe(0);
    expect(await prisma.orderItem.count({ where: { orderId } })).toBe(0);
    expect(await prisma.orderStatusEntry.count({ where: { orderId } })).toBe(0);
    expect(await prisma.outboxEvent.count({ where: { aggregateId: orderId } })).toBe(0);
  });
});
