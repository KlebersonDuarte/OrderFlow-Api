import { describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { CreateOrderService } from './create-order.service';
import { PlaceOrderService } from './place-order.service';

const input = { items: [{ productCode: 'KEYBOARD', quantity: 1 }] };

function createSubject() {
  const findUnique = vi.fn().mockResolvedValue(null);
  const execute = vi.fn().mockResolvedValue({ id: 'order-1' });
  const service = new PlaceOrderService(
    { orderRequest: { findUnique } } as unknown as PrismaService,
    { execute } as unknown as CreateOrderService,
  );
  return { service, findUnique, execute };
}

describe('PlaceOrderService', () => {
  it('skips idempotency lookups for existing clients without a key', async () => {
    const { service, findUnique } = createSubject();
    await expect(service.execute('customer', input)).resolves.toMatchObject({ replayed: false });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('keeps the previous order even if the product price changes', async () => {
    const { service, execute, findUnique } = createSubject();
    await service.execute('customer', input, 'order-key');
    const identity = execute.mock.calls[0][2];
    const order = { id: 'order-1', totalAmount: '50.00' };
    findUnique.mockResolvedValueOnce({ ...identity, order });
    expect(await service.execute('customer', input, 'order-key')).toEqual({
      order,
      replayed: true,
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('propagates unrelated constraint failures when no matching request exists', async () => {
    const { service, execute, findUnique } = createSubject();
    const error = new Prisma.PrismaClientKnownRequestError('Order code conflict', {
      code: 'P2002',
      clientVersion: 'test',
    });
    execute.mockRejectedValueOnce(error);
    await expect(service.execute('customer', input, 'order-key')).rejects.toBe(error);
    expect(findUnique).toHaveBeenCalledTimes(2);
  });
});
