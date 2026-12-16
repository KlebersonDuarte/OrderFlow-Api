import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service';
import { MessagingService } from './messaging.service';
import { OutboxDispatcherService } from './outbox-dispatcher.service';

function createDispatcher(eventAttempts = 1) {
  const lockedAt = new Date('2026-12-15T12:00:00.000Z');

  const event = {
    id: 'event-123',
    eventType: 'ORDER_CREATED',
    payload: { userId: 'user-123', orderId: 'order-123' },
    attempts: eventAttempts,
    lockedAt,
  };

  const prisma = {
    $queryRaw: vi.fn().mockResolvedValue([event]),
    outboxEvent: {
      updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 }),
    },
  };

  const messaging = {
    publishOutboxEvent: vi.fn().mockResolvedValue({ id: 'job-123' }),
  };

  const config = {
    get: vi.fn((_key: string, defaultValue?: unknown) => defaultValue),
  };

  const service = new OutboxDispatcherService(
    config as unknown as ConfigService,
    prisma as unknown as PrismaService,
    messaging as unknown as MessagingService,
  );

  return { service, prisma, messaging, event };
}

describe('OutboxDispatcherService', () => {
  it('claims an event, publishes it and marks it as published', async () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { service, prisma, messaging, event } = createDispatcher();

    const result = await service.dispatchPendingEvents();

    expect(messaging.publishOutboxEvent).toHaveBeenCalledWith(event);
    expect(log).toHaveBeenCalledWith({ event: 'outbox.published', eventId: event.id, attempts: 1 });
    expect(prisma.$queryRaw).toHaveBeenCalledOnce();
    expect(prisma.outboxEvent.updateMany).toHaveBeenCalledTimes(2);

    expect(prisma.outboxEvent.updateMany).toHaveBeenLastCalledWith({
      where: {
        id: event.id,
        status: 'PROCESSING',
        lockedAt: event.lockedAt,
      },
      data: expect.objectContaining({
        status: 'PUBLISHED',
        lockedAt: null,
        lastError: null,
      }),
    });

    expect(result).toEqual({
      claimed: 1,
      published: 1,
      retryScheduled: 0,
      failed: 0,
    });
  });

  it('schedules a retry when publishing to BullMQ fails', async () => {
    const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const { service, prisma, messaging, event } = createDispatcher();

    messaging.publishOutboxEvent.mockRejectedValue(new Error('Redis unavailable'));

    const result = await service.dispatchPendingEvents();
    const retryUpdate = prisma.outboxEvent.updateMany.mock.calls[1][0];

    expect(retryUpdate.where).toEqual({
      id: event.id,
      status: 'PROCESSING',
      lockedAt: event.lockedAt,
    });

    expect(retryUpdate.data.status).toBe('PENDING');
    expect(retryUpdate.data.lockedAt).toBeNull();
    expect(retryUpdate.data.lastError).toBe('Publication failed');
    expect(retryUpdate.data.availableAt).toBeInstanceOf(Date);

    expect(result).toEqual({
      claimed: 1,
      published: 0,
      retryScheduled: 1,
      failed: 0,
    });

    expect(warnSpy).toHaveBeenCalledWith({
      event: 'outbox.retry_scheduled',
      eventId: event.id,
      attempts: 1,
      delayMs: 1000,
    });
  });

  it('marks a publish event as failed when the maximum attempts are exhausted', async () => {
    const errorSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    const { service, prisma, messaging } = createDispatcher(8);

    messaging.publishOutboxEvent.mockRejectedValue(new Error('Invalid event payload'));

    const result = await service.dispatchPendingEvents();
    const retryUpdate = prisma.outboxEvent.updateMany.mock.calls[1][0];

    expect(retryUpdate.data.status).toBe('FAILED');
    expect(retryUpdate.data.lastError).toBe('Publication failed');
    expect(result.failed).toBe(1);
    expect(result.retryScheduled).toBe(0);

    expect(errorSpy).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith({
      event: 'outbox.failed',
      eventId: 'event-123',
      attempts: 8,
    });
  });
});
