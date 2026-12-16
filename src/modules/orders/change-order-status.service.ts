import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import type { User } from '../../generated/prisma/client';
import { OutboxService } from '../messaging/outbox.service';
import type { ChangeOrderStatusDto } from './change-order-status.dto';

@Injectable()
export class ChangeOrderStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  async execute(
    actor: Pick<User, 'id' | 'role'>,
    id: string,
    status: ChangeOrderStatusDto['status'],
  ) {
    const cancel = status === 'CANCELED';
    if (actor.role !== (cancel ? 'USER' : 'ADMIN')) {
      throw new ForbiddenException('Sem permissão para alterar o pedido.');
    }
    const scope = cancel ? { id, userId: actor.id } : { id };
    const previous = status === 'COMPLETED' ? 'PROCESSING' : 'PENDING';

    return this.prisma.$transaction(async (transaction) => {
      // Check the previous status in the write so two competing transitions cannot both win.
      const [order] = await transaction.order.updateManyAndReturn({
        where: { ...scope, status: previous },
        data: { status },
        select: { id: true, userId: true, status: true },
      });

      if (!order) {
        const exists = await transaction.order.findFirst({ where: scope, select: { id: true } });
        if (!exists) throw new NotFoundException('Pedido não encontrado.');
        throw new ConflictException('O status atual do pedido não permite essa alteração.');
      }

      await transaction.orderStatusEntry.create({
        data: {
          orderId: order.id,
          actorId: actor.id,
          actorRole: actor.role,
          previousStatus: previous,
          status: order.status,
        },
      });
      await this.outbox.append(transaction, {
        aggregateType: 'order',
        aggregateId: order.id,
        eventType: 'ORDER_STATUS_CHANGED',
        payload: { userId: order.userId, orderId: order.id, status: order.status },
      });
      return { id: order.id, status: order.status };
    });
  }
}
