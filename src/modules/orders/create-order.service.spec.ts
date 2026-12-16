import { describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { OutboxService } from '../messaging/outbox.service';
import { CreateOrderService } from './create-order.service';

const userId = 'user-1';
const item = { productName: ' Teclado ', quantity: 2, unitPrice: '120.50' };

function createSubject() {
  const transaction = {
    user: { findUnique: vi.fn().mockResolvedValue({ id: userId, isActive: true, role: 'USER' }) },
    order: { create: vi.fn().mockResolvedValue({ id: 'order-1', userId }) },
  };
  const prisma = {
    $transaction: vi.fn((callback: (tx: typeof transaction) => Promise<unknown>) =>
      callback(transaction),
    ),
  };
  const outbox = { append: vi.fn().mockResolvedValue({ id: 'event-1' }) };
  const service = new CreateOrderService(
    prisma as unknown as PrismaService,
    outbox as unknown as OutboxService,
  );

  return { service, prisma, transaction, outbox };
}

describe('CreateOrderService', () => {
  it('calculates the total and appends the event through the order transaction', async () => {
    const { service, transaction, outbox } = createSubject();
    const order = await service.execute(userId, {
      description: 'Periféricos',
      items: [item, { productName: 'Mouse', quantity: 1, unitPrice: '59.90' }],
    });

    expect(transaction.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: userId } }),
    );
    expect(transaction.order.create).toHaveBeenCalledWith({
      data: {
        code: expect.stringMatching(/^OF-[a-f0-9]{24}$/),
        userId,
        description: 'Periféricos',
        status: 'PENDING',
        history: { create: { status: 'PENDING', actorId: userId, actorRole: 'USER' } },
        totalAmount: new Prisma.Decimal('300.90'),
        items: {
          create: [
            { productName: 'Teclado', quantity: 2, unitPrice: new Prisma.Decimal('120.50') },
            { productName: 'Mouse', quantity: 1, unitPrice: new Prisma.Decimal('59.90') },
          ],
        },
      },
      include: { items: { orderBy: { id: 'asc' } } },
    });
    expect(outbox.append).toHaveBeenCalledOnce();
    expect(outbox.append).toHaveBeenCalledWith(transaction, {
      aggregateType: 'order',
      aggregateId: order.id,
      eventType: 'ORDER_CREATED',
      payload: { userId, orderId: order.id },
    });
  });

  it.each([
    { quantity: 3, unitPrice: '0.10', total: '0.30' },
    { quantity: 1, unitPrice: '9999999999.99', total: '9999999999.99' },
  ])('persists the exact total $total', async ({ quantity, unitPrice, total }) => {
    const { service, transaction } = createSubject();
    await service.execute(userId, { items: [{ ...item, quantity, unitPrice }] });
    expect(transaction.order.create.mock.calls[0][0].data.totalAmount.toFixed(2)).toBe(total);
  });

  it.each([null, { id: userId, isActive: false }])(
    'rejects a missing or inactive user (%j) without writing',
    async (user) => {
      const { service, transaction, outbox } = createSubject();
      transaction.user.findUnique.mockResolvedValueOnce(user);
      await expect(service.execute(userId, { items: [item] })).rejects.toThrow('active user');
      expect(transaction.order.create).not.toHaveBeenCalled();
      expect(outbox.append).not.toHaveBeenCalled();
    },
  );

  it.each([
    { reason: 'no items', items: [] },
    { reason: 'blank name', items: [{ ...item, productName: '   ' }] },
    { reason: 'long name', items: [{ ...item, productName: 'x'.repeat(161) }] },
    ...[0, -1, 1.5, 2_147_483_648].map((quantity) => ({
      reason: `invalid quantity ${quantity}`,
      items: [{ ...item, quantity }],
    })),
    ...['0.00', '-1', '1.001', 'NaN', '1e2', '10000000000.00'].map((unitPrice) => ({
      reason: `invalid price ${unitPrice}`,
      items: [{ ...item, unitPrice }],
    })),
    {
      reason: 'total overflow',
      items: [item, { ...item, unitPrice: '9999999999.99', quantity: 1 }],
    },
  ])('rejects $reason before opening a transaction', async ({ items }) => {
    const { service, prisma } = createSubject();
    await expect(service.execute(userId, { items })).rejects.toThrow();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
