import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../../database/prisma.service';
import { type OrderRequest, Prisma } from '../../generated/prisma/client';
import { OutboxService } from '../messaging/outbox.service';

interface OrderItemInput {
  productName: string;
  quantity: number;
  unitPrice: string;
}

export interface CreateOrderInput {
  description?: string;
  items: OrderItemInput[];
}

const MAX_AMOUNT = new Prisma.Decimal('9999999999.99');
const MAX_QUANTITY = 2_147_483_647;

@Injectable()
export class CreateOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  async execute(
    userId: string,
    input: CreateOrderInput,
    identity?: Pick<OrderRequest, 'keyHash' | 'requestHash'>,
  ) {
    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new Error('An order must have at least one item');
    }

    const items = input.items.map((item) => this.validateItem(item));
    const totalAmount = items.reduce(
      (total, item) => total.plus(item.unitPrice.times(item.quantity)),
      new Prisma.Decimal(0),
    );
    if (totalAmount.gt(MAX_AMOUNT)) {
      throw new BadRequestException('O valor total excede o limite permitido.');
    }

    return this.prisma.$transaction(async (transaction) => {
      const user = await transaction.user.findUnique({
        where: { id: userId },
        select: { id: true, isActive: true, role: true },
      });
      if (!user?.isActive) {
        throw new UnauthorizedException('An active user is required to create an order');
      }

      const order = await transaction.order.create({
        data: {
          code: `OF-${randomBytes(12).toString('hex')}`,
          userId: user.id,
          description: input.description,
          status: 'PENDING',
          totalAmount,
          items: { create: items },
          history: { create: { status: 'PENDING', actorId: user.id, actorRole: user.role } },
          request: identity ? { create: identity } : undefined,
        },
        include: { items: { orderBy: { id: 'asc' } } },
      });

      await this.outbox.append(transaction, {
        aggregateType: 'order',
        aggregateId: order.id,
        eventType: 'ORDER_CREATED',
        payload: { userId: order.userId, orderId: order.id },
      });

      return order;
    });
  }

  private validateItem(item: OrderItemInput) {
    const productName = item.productName.trim();
    if (!productName || [...productName].length > 160) {
      throw new Error('Product name must contain between 1 and 160 characters');
    }
    const { quantity, unitPrice } = item;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new Error('Item quantity must be a positive 32-bit integer');
    }
    if (typeof unitPrice !== 'string' || !/^\d{1,10}(?:\.\d{1,2})?$/.test(unitPrice)) {
      throw new Error('Unit price must fit Decimal(12,2)');
    }
    const price = new Prisma.Decimal(unitPrice);
    if (price.lte(0)) {
      throw new Error('Unit price must be positive');
    }

    return { productName, quantity, unitPrice: price };
  }
}
