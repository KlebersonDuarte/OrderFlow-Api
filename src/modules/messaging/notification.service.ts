import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { OrderStatus } from '../../generated/prisma/client';
import { OrderNotificationJob } from './messaging.service';

export type NotificationProcessingResult = 'created' | 'duplicate';

interface OrderNotificationContent {
  title: string;
  message: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class NotificationService {
  constructor(private readonly prisma: PrismaService) {}

  async processOrderNotification(
    payload: OrderNotificationJob,
  ): Promise<NotificationProcessingResult> {
    this.validatePayload(payload);

    try {
      return await this.prisma.$transaction(async (transaction) => {
        const existing = await transaction.notification.findUnique({
          where: { sourceEventId: payload.eventId },
          select: { id: true },
        });

        if (existing) {
          return 'duplicate';
        }

        const order = await transaction.order.findUnique({
          where: { id: payload.orderId },
          select: {
            id: true,
            code: true,
            userId: true,
            status: true,
          },
        });

        if (!order) {
          throw new Error(`Order ${payload.orderId} was not found`);
        }

        if (order.userId !== payload.userId) {
          throw new Error(
            `Order ${payload.orderId} does not belong to user ${payload.userId}`,
          );
        }

        const content = this.buildContent(payload, order.code, payload.status ?? order.status);

        await transaction.notification.create({
          data: {
            userId: order.userId,
            orderId: order.id,
            sourceEventId: payload.eventId,
            type: payload.eventType,
            title: content.title,
            message: content.message,
          },
        });

        return 'created';
      });
    } catch (error) {
      if (!this.isUniqueConstraintError(error)) {
        throw error;
      }

      const existing = await this.prisma.notification.findUnique({
        where: { sourceEventId: payload.eventId },
        select: { id: true },
      });

      if (existing) {
        return 'duplicate';
      }

      throw error;
    }
  }

  private buildContent(
    payload: OrderNotificationJob,
    orderCode: string,
    orderStatus: string,
  ): OrderNotificationContent {
    switch (payload.eventType) {
      case 'ORDER_CREATED':
        return {
          title: 'Pedido criado',
          message: `Seu pedido ${orderCode} foi criado com sucesso.`,
        };
      case 'ORDER_STATUS_CHANGED':
        return {
          title: 'Status do pedido atualizado',
          message: `O pedido ${orderCode} teve seu status atualizado para ${orderStatus}.`,
        };
      default: {
        const unsupportedEvent: never = payload.eventType;
        throw new Error(`Unsupported notification event: ${unsupportedEvent}`);
      }
    }
  }

  private validatePayload(payload: OrderNotificationJob): void {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Notification job payload must be an object');
    }

    if (
      !UUID_PATTERN.test(payload.eventId) ||
      !UUID_PATTERN.test(payload.userId) ||
      !UUID_PATTERN.test(payload.orderId)
    ) {
      throw new Error('Notification job payload contains an invalid identifier');
    }

    if (
      payload.status !== undefined && !Object.values(OrderStatus).includes(payload.status)
    ) {
      throw new Error('Notification job payload contains an invalid order status');
    }

    if (
      payload.eventType !== 'ORDER_CREATED' &&
      payload.eventType !== 'ORDER_STATUS_CHANGED'
    ) {
      throw new Error(`Unsupported notification event: ${String(payload.eventType)}`);
    }
  }

  private isUniqueConstraintError(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'P2002'
    );
  }
}
