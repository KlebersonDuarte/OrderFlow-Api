import { Injectable } from '@nestjs/common';
import { OutboxEvent, Prisma } from '../../generated/prisma/client';
import { OrderOutboxEventType } from './messaging.constants';

export interface AppendOutboxEventInput {
  aggregateType: string;
  aggregateId: string;
  eventType: OrderOutboxEventType;
  payload: Prisma.InputJsonValue;
}

@Injectable()
export class OutboxService {
  /**
   * Appends an event using the caller's Prisma transaction.
   * The business record and its outbox event must be committed together.
   */
  append(
    transaction: Prisma.TransactionClient,
    input: AppendOutboxEventInput,
  ): Promise<OutboxEvent> {
    return transaction.outboxEvent.create({
      data: {
        aggregateType: input.aggregateType,
        aggregateId: input.aggregateId,
        eventType: input.eventType,
        payload: input.payload,
      },
    });
  }
}
