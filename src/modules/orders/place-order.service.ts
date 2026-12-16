import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PRODUCT_CATALOG } from '../../config/product-catalog';
import { PrismaService } from '../../database/prisma.service';
import { Prisma } from '../../generated/prisma/client';
import { CreateOrderDto } from './create-order.dto';
import { CreateOrderService } from './create-order.service';

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function identifyRequest(userId: string, key: string, input: CreateOrderDto) {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    throw new BadRequestException('Idempotency-Key inválida.');
  }

  // A retry is identified by client intent, independent of item order or later price changes.
  const items = input.items.map(({ productCode, quantity }) => [productCode, quantity] as const);
  items.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    keyHash: digest([userId, key]),
    requestHash: digest([input.description ?? null, items]),
  };
}

@Injectable()
export class PlaceOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly createOrder: CreateOrderService,
  ) {}

  async execute(userId: string, input: CreateOrderDto, key?: string) {
    const identity = key === undefined ? undefined : identifyRequest(userId, key, input);
    if (identity) {
      const existing = await this.findPrevious(userId, identity);
      if (existing) return { order: existing, replayed: true };
    }

    const items = input.items.map(({ productCode, quantity }) => {
      const product = PRODUCT_CATALOG.find((entry) => entry.productCode === productCode);
      if (!product) throw new BadRequestException('Produto indisponível no catálogo.');
      return { productName: product.productName, unitPrice: product.unitPrice, quantity };
    });

    try {
      const order = await this.createOrder.execute(
        userId,
        { description: input.description, items },
        identity,
      );
      return { order, replayed: false };
    } catch (error) {
      // Two callers can miss the lookup. The unique key decides which transaction commits.
      if (
        identity &&
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const winner = await this.findPrevious(userId, identity);
        if (winner) return { order: winner, replayed: true };
      }
      throw error;
    }
  }

  private async findPrevious(userId: string, identity: ReturnType<typeof identifyRequest>) {
    const request = await this.prisma.orderRequest.findUnique({
      where: { keyHash: identity.keyHash, order: { userId } },
      include: { order: { include: { items: { orderBy: { id: 'asc' } } } } },
    });
    if (!request) return null;
    if (request.requestHash !== identity.requestHash) {
      throw new ConflictException('Idempotency-Key já usada com outro pedido.');
    }
    return request.order;
  }
}
