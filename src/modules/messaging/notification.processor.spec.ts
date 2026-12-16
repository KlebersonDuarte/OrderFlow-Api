import { describe, expect, it, vi } from 'vitest';
import { Job } from 'bullmq';
import { NotificationProcessor } from './notification.processor';
import { NotificationService } from './notification.service';
import { OrderNotificationJob } from './messaging.service';
import { Logger } from '@nestjs/common';

const payload: OrderNotificationJob = {
  eventId: '1f9e4a2b-87d4-4e81-9c5d-6a7b8c9d0e1f',
  eventType: 'ORDER_CREATED',
  userId: '2f9e4a2b-87d4-4e81-9c5d-6a7b8c9d0e1f',
  orderId: '3f9e4a2b-87d4-4e81-9c5d-6a7b8c9d0e1f',
};

function createJob(name = 'order.created', data: unknown = payload) {
  return { name, data } as Job<OrderNotificationJob>;
}

describe('NotificationProcessor', () => {
  it('delegates a valid order-created job to the notification service', async () => {
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    const notificationService = {
      processOrderNotification: vi.fn().mockResolvedValue('created'),
    };

    const processor = new NotificationProcessor(
      notificationService as unknown as NotificationService,
    );

    await processor.process(createJob());

    expect(notificationService.processOrderNotification).toHaveBeenCalledWith(payload);

    expect(logSpy).toHaveBeenCalledWith({
      event: 'notification.created',
      eventId: payload.eventId,
    });
  });

  it('omits malformed identifiers and payload fields from failure logs', () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const processor = new NotificationProcessor({} as NotificationService);
    processor.onFailure(createJob('order.created', { ...payload, eventId: 'private-value' }));
    expect(error).toHaveBeenCalledWith({
      event: 'notification.attempt_failed',
      eventId: undefined,
      attempts: undefined,
    });
    processor.onFailure(undefined);
  });

  it('rejects a job whose name does not match its event type', async () => {
    const notificationService = {
      processOrderNotification: vi.fn(),
    };
    const processor = new NotificationProcessor(
      notificationService as unknown as NotificationService,
    );

    await expect(processor.process(createJob('order.status-changed'))).rejects.toThrow(
      'Unsupported notification job',
    );
    expect(notificationService.processOrderNotification).not.toHaveBeenCalled();
  });

  it('rejects a malformed job payload', async () => {
    const notificationService = {
      processOrderNotification: vi.fn(),
    };
    const processor = new NotificationProcessor(
      notificationService as unknown as NotificationService,
    );

    await expect(processor.process(createJob('order.created', null))).rejects.toThrow(
      'invalid payload',
    );
  });
});
