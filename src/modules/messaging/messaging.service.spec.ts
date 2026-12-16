import { describe, expect, it, vi } from 'vitest';
import { Queue } from 'bullmq';
import { MessagingService, OrderNotificationJob } from './messaging.service';

function createService() {
  const queue = {
    add: vi.fn().mockResolvedValue({ id: 'queued-job' }),
  };

  return {
    service: new MessagingService(queue as unknown as Queue<OrderNotificationJob>),
    queue,
  };
}

describe('MessagingService', () => {
  it('publishes an order-created event with a deterministic job ID', async () => {
    const { service, queue } = createService();

    await service.publishOutboxEvent({
      id: 'event-123',
      eventType: 'ORDER_CREATED',
      payload: { userId: 'user-123', orderId: 'order-123' },
    });

    expect(queue.add).toHaveBeenCalledWith(
      'order.created',
      {
        eventId: 'event-123',
        eventType: 'ORDER_CREATED',
        userId: 'user-123',
        orderId: 'order-123',
      },
      { jobId: 'outbox-event-123' },
    );
  });

  it('rejects invalid status snapshots before queueing the event', async () => {
    const { service, queue } = createService();
    await expect(
      service.publishOutboxEvent({
        id: 'event-123',
        eventType: 'ORDER_STATUS_CHANGED',
        payload: { userId: 'user-123', orderId: 'order-123', status: 'UNKNOWN' },
      }),
    ).rejects.toThrow('invalid order status');
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('rejects unsupported event types', async () => {
    const { service } = createService();

    await expect(
      service.publishOutboxEvent({
        id: 'event-123',
        eventType: 'USER_CREATED',
        payload: { userId: 'user-123', orderId: 'order-123' },
      }),
    ).rejects.toThrow('Unsupported outbox event type: USER_CREATED');
  });

  it('rejects payloads without the required order identifiers', async () => {
    const { service } = createService();

    await expect(
      service.publishOutboxEvent({
        id: 'event-123',
        eventType: 'ORDER_CREATED',
        payload: { userId: 'user-123' },
      }),
    ).rejects.toThrow('Outbox event payload must contain a valid orderId');
  });
});
