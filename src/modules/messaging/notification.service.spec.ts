import { describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service';
import { NotificationService } from './notification.service';
import { OrderNotificationJob } from './messaging.service';

const EVENT_ID = '1f9e4a2b-87d4-4e81-9c5d-6a7b8c9d0e1f';
const USER_ID = '2f9e4a2b-87d4-4e81-9c5d-6a7b8c9d0e1f';
const ORDER_ID = '3f9e4a2b-87d4-4e81-9c5d-6a7b8c9d0e1f';

const payload: OrderNotificationJob = {
  eventId: EVENT_ID,
  eventType: 'ORDER_CREATED',
  userId: USER_ID,
  orderId: ORDER_ID,
};

function createSubject() {
  const transaction = {
    notification: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: 'notification-id' }),
    },
    order: {
      findUnique: vi.fn().mockResolvedValue({
        id: ORDER_ID,
        code: 'ORD-1001',
        userId: USER_ID,
        status: 'PENDING',
      }),
    },
  };

  const prisma = {
    $transaction: vi.fn(
      async (callback: (tx: typeof transaction) => Promise<unknown>) =>
        callback(transaction),
    ),
    notification: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
  };

  return {
    service: new NotificationService(prisma as unknown as PrismaService),
    transaction,
    prisma,
  };
}

describe('NotificationService', () => {
  it('creates a notification for a valid order event', async () => {
    const { service, transaction } = createSubject();

    const result = await service.processOrderNotification(payload);

    expect(result).toBe('created');
    expect(transaction.notification.create).toHaveBeenCalledWith({
      data: {
        userId: USER_ID,
        orderId: ORDER_ID,
        sourceEventId: EVENT_ID,
        type: 'ORDER_CREATED',
        title: 'Pedido criado',
        message: 'Seu pedido ORD-1001 foi criado com sucesso.',
      },
    });
  });

  it('does not create a notification when the event was already processed', async () => {
    const { service, transaction } = createSubject();
    transaction.notification.findUnique.mockResolvedValue({ id: 'existing-id' });

    const result = await service.processOrderNotification(payload);

    expect(result).toBe('duplicate');
    expect(transaction.order.findUnique).not.toHaveBeenCalled();
    expect(transaction.notification.create).not.toHaveBeenCalled();
  });

  it('rejects an event when the order belongs to another user', async () => {
    const { service, transaction } = createSubject();
    transaction.order.findUnique.mockResolvedValue({
      id: ORDER_ID,
      code: 'ORD-1001',
      userId: '4f9e4a2b-87d4-4e81-9c5d-6a7b8c9d0e1f',
      status: 'PENDING',
    });

    await expect(service.processOrderNotification(payload)).rejects.toThrow(
      'does not belong to user',
    );
    expect(transaction.notification.create).not.toHaveBeenCalled();
  });

  it('treats a concurrent unique-constraint conflict as a duplicate', async () => {
    const { service, transaction, prisma } = createSubject();
    transaction.notification.create.mockRejectedValue({ code: 'P2002' });
    prisma.notification.findUnique.mockResolvedValue({ id: 'created-by-another-worker' });

    const result = await service.processOrderNotification(payload);

    expect(result).toBe('duplicate');
    expect(prisma.notification.findUnique).toHaveBeenCalledWith({
      where: { sourceEventId: EVENT_ID },
      select: { id: true },
    });
  });

  it('keeps processing legacy status events without a snapshot', async () => {
    const { service, transaction } = createSubject();
    await service.processOrderNotification({ ...payload, eventType: 'ORDER_STATUS_CHANGED' });
    expect(transaction.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ message: expect.stringContaining('PENDING') }),
    });
  });

  it('rejects malformed identifiers before accessing the database', async () => {
    const { service, prisma } = createSubject();

    await expect(
      service.processOrderNotification({ ...payload, eventId: 'not-a-uuid' }),
    ).rejects.toThrow('invalid identifier');
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
