import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { isUUID } from 'class-validator';
import { Job } from 'bullmq';
import {
  NOTIFICATION_JOB_NAMES,
  NOTIFICATIONS_QUEUE,
  OrderOutboxEventType,
} from './messaging.constants';
import { OrderNotificationJob } from './messaging.service';
import { NotificationService } from './notification.service';

@Processor(NOTIFICATIONS_QUEUE)
export class NotificationProcessor extends WorkerHost {
  private readonly logger = new Logger(NotificationProcessor.name);

  constructor(private readonly notificationService: NotificationService) {
    super();
  }

  async process(job: Job<OrderNotificationJob>): Promise<void> {
    const payload = this.validateJob(job);

    const result = await this.notificationService.processOrderNotification(payload);

    this.logger.log({ event: 'notification.' + result, eventId: payload.eventId });
  }

  @OnWorkerEvent('failed')
  onFailure(job?: Job<OrderNotificationJob>) {
    const eventId = job?.data?.eventId;
    this.logger.error({
      event: 'notification.attempt_failed',
      eventId: isUUID(eventId) ? eventId : undefined,
      attempts: job?.attemptsMade,
    });
  }

  @OnWorkerEvent('error')
  onError() {
    this.logger.error({ event: 'notification.worker_error' });
  }

  private validateJob(job: Job<OrderNotificationJob>): OrderNotificationJob {
    if (!job || typeof job !== 'object' || !job.data || typeof job.data !== 'object') {
      throw new Error('Notification queue job has an invalid payload');
    }

    const payload = job.data;
    const eventType = payload.eventType as OrderOutboxEventType;
    const expectedJobName = NOTIFICATION_JOB_NAMES[eventType];

    if (!expectedJobName || job.name !== expectedJobName) {
      throw new Error(`Unsupported notification job: ${job.name} (${String(payload.eventType)})`);
    }

    if (
      typeof payload.eventId !== 'string' ||
      typeof payload.userId !== 'string' ||
      typeof payload.orderId !== 'string'
    ) {
      throw new Error('Notification queue job is missing required identifiers');
    }

    return payload;
  }
}
