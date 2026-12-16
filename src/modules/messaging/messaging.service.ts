import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import { OrderStatus } from '../../generated/prisma/client';
import {
  NOTIFICATION_JOB_NAMES,
  NOTIFICATIONS_QUEUE,
  OrderOutboxEventType,
} from './messaging.constants';

export interface OrderNotificationJob {
  eventId: string;
  eventType: OrderOutboxEventType;
  userId: string;
  orderId: string;
  status?: OrderStatus;
}

export interface PublishableOutboxEvent {
  id: string;
  eventType: string;
  payload: unknown;
}

@Injectable()
export class MessagingService {
  constructor(
    @InjectQueue(NOTIFICATIONS_QUEUE)
    private readonly notificationsQueue: Queue<OrderNotificationJob>,
  ) {}

  async publishOutboxEvent(
    event: PublishableOutboxEvent,
  ): Promise<Job<OrderNotificationJob>> {
    const eventType = event.eventType as OrderOutboxEventType;
    const jobName = NOTIFICATION_JOB_NAMES[eventType];

    if (!jobName) {
      throw new Error(`Unsupported outbox event type: ${event.eventType}`);
    }

    const payload = this.parseOrderPayload(event.payload);

    return this.notificationsQueue.add(
      jobName,
      {
        eventId: event.id,
        eventType,
        ...payload,
      },
      {
        // The prefix avoids numeric-only IDs and the colon separator reserved by BullMQ.
        jobId: `outbox-${event.id}`,
      },
    );
  }

  private parseOrderPayload(
    payload: unknown,
  ): Pick<OrderNotificationJob, 'userId' | 'orderId' | 'status'> {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new Error('Outbox event payload must be a JSON object');
    }

    const data = payload as Record<string, unknown>;

    if (typeof data.userId !== 'string' || data.userId.length === 0) {
      throw new Error('Outbox event payload must contain a valid userId');
    }

    if (typeof data.orderId !== 'string' || data.orderId.length === 0) {
      throw new Error('Outbox event payload must contain a valid orderId');
    }

    if (data.status !== undefined && !Object.values(OrderStatus).includes(data.status as OrderStatus)) {
      throw new Error('Outbox event payload contains an invalid order status');
    }

    return {
      userId: data.userId,
      orderId: data.orderId,
      ...(data.status !== undefined ? { status: data.status as OrderStatus } : {}),
    };
  }
}
