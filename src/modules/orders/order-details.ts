import type { Order, OrderItem } from '../../generated/prisma/client';

export function orderDetails<
  T extends Pick<Order, 'totalAmount'>,
  I extends Pick<OrderItem, 'unitPrice'>,
>(order: T & { items: I[] }) {
  const { totalAmount, items, ...fields } = order;
  return {
    ...fields,
    totalAmount: totalAmount.toFixed(2),
    items: items.map(({ unitPrice, ...item }) => ({ ...item, unitPrice: unitPrice.toFixed(2) })),
  };
}
