import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/client';
import { OutboxService } from './outbox.service';

describe('OutboxService', () => {
  it('creates the event through the caller transaction', async () => {
    const createdEvent = { id: 'event-123' };
    const create = vi.fn().mockResolvedValue(createdEvent);
    const transaction = {
      outboxEvent: { create },
    } as unknown as Prisma.TransactionClient;
    const service = new OutboxService();

    const result = await service.append(transaction, {
      aggregateType: 'order',
      aggregateId: 'order-123',
      eventType: 'ORDER_CREATED',
      payload: { userId: 'user-123', orderId: 'order-123' },
    });

    expect(result).toBe(createdEvent);
    expect(create).toHaveBeenCalledWith({
      data: {
        aggregateType: 'order',
        aggregateId: 'order-123',
        eventType: 'ORDER_CREATED',
        payload: { userId: 'user-123', orderId: 'order-123' },
      },
    });
  });
});
