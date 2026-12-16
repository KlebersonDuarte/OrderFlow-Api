import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { clearInterval, setInterval } from 'node:timers';
import { PrismaService } from '../../database/prisma.service';
import { OUTBOX_DISPATCH_CONFIG } from './messaging.constants';
import { MessagingService } from './messaging.service';

interface ClaimedOutboxEvent {
  id: string;
  eventType: string;
  payload: unknown;
  attempts: number;
  lockedAt: Date;
}

export interface OutboxDispatchResult {
  claimed: number;
  published: number;
  retryScheduled: number;
  failed: number;
}

const EMPTY_RESULT: OutboxDispatchResult = {
  claimed: 0,
  published: 0,
  retryScheduled: 0,
  failed: 0,
};

@Injectable()
export class OutboxDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboxDispatcherService.name);
  private readonly enabled: boolean;
  private readonly pollIntervalMs: number;
  private pollingTimer?: ReturnType<typeof setInterval>;
  private dispatchInProgress = false;

  constructor(
    configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly messagingService: MessagingService,
  ) {
    const enabledValue = configService.get<string | boolean>('OUTBOX_DISPATCHER_ENABLED');
    this.enabled = enabledValue !== false && enabledValue !== 'false';

    const configuredInterval = Number(
      configService.get<string | number>(
        'OUTBOX_POLL_INTERVAL_MS',
        OUTBOX_DISPATCH_CONFIG.DEFAULT_POLL_INTERVAL_MS,
      ),
    );
    this.pollIntervalMs =
      Number.isFinite(configuredInterval) && configuredInterval > 0
        ? configuredInterval
        : OUTBOX_DISPATCH_CONFIG.DEFAULT_POLL_INTERVAL_MS;
  }

  onModuleInit(): void {
    if (!this.enabled) {
      this.logger.log({ event: 'outbox.disabled' });
      return;
    }

    this.pollingTimer = setInterval(() => {
      void this.dispatchSafely();
    }, this.pollIntervalMs);
    this.pollingTimer.unref?.();

    void this.dispatchSafely();
    this.logger.log({ event: 'outbox.started', intervalMs: this.pollIntervalMs });
  }

  onModuleDestroy(): void {
    if (this.pollingTimer) {
      clearInterval(this.pollingTimer);
      this.pollingTimer = undefined;
    }
  }

  /** Runs one polling cycle. Exposed to support deterministic tests and operations. */
  async dispatchPendingEvents(): Promise<OutboxDispatchResult> {
    if (this.dispatchInProgress) {
      return EMPTY_RESULT;
    }

    this.dispatchInProgress = true;

    try {
      await this.failExpiredLeasesThatExhaustedAttempts();
      const events = await this.claimPendingEvents();
      const result: OutboxDispatchResult = {
        ...EMPTY_RESULT,
        claimed: events.length,
      };

      for (const event of events) {
        try {
          await this.messagingService.publishOutboxEvent(event);
        } catch {
          const scheduled = await this.schedulePublishRetry(event);
          if (scheduled === 'retry') {
            result.retryScheduled += 1;
          } else if (scheduled === 'failed') {
            result.failed += 1;
          }
          continue;
        }

        try {
          const published = await this.markAsPublished(event);
          if (published) {
            result.published += 1;
            this.logger.log({
              event: 'outbox.published',
              eventId: event.id,
              attempts: event.attempts,
            });
          } else {
            this.logger.warn({ event: 'outbox.lease_lost', eventId: event.id, enqueued: true });
          }
        } catch {
          // The queue add may have succeeded. Leave the lease to expire and let
          // the deterministic BullMQ job ID plus consumer idempotency handle replay.
          this.logger.error({ event: 'outbox.confirmation_failed', eventId: event.id });
        }
      }

      return result;
    } finally {
      this.dispatchInProgress = false;
    }
  }

  private async dispatchSafely(): Promise<void> {
    try {
      await this.dispatchPendingEvents();
    } catch {
      this.logger.error({ event: 'outbox.dispatch_failed' });
    }
  }

  private async failExpiredLeasesThatExhaustedAttempts(): Promise<void> {
    const leaseExpiredBefore = new Date(Date.now() - OUTBOX_DISPATCH_CONFIG.LEASE_DURATION_MS);

    const expired = await this.prisma.outboxEvent.updateMany({
      where: {
        status: 'PROCESSING',
        attempts: { gte: OUTBOX_DISPATCH_CONFIG.MAX_PUBLISH_ATTEMPTS },
        lockedAt: { lt: leaseExpiredBefore },
      },
      data: {
        status: 'FAILED',
        lockedAt: null,
        lastError: 'Dispatcher lease expired after maximum publish attempts',
      },
    });
    if (expired.count)
      this.logger.error({ event: 'outbox.leases_exhausted', count: expired.count });
  }

  private claimPendingEvents(): Promise<ClaimedOutboxEvent[]> {
    return this.prisma.$queryRaw<ClaimedOutboxEvent[]>`
      WITH candidates AS (
        SELECT id
        FROM outbox_events
        WHERE (
          (status = 'PENDING' AND available_at <= NOW())
          OR (
            status = 'PROCESSING'
            AND locked_at <= NOW() - (${OUTBOX_DISPATCH_CONFIG.LEASE_DURATION_MS} * INTERVAL '1 millisecond')
          )
        )
        AND attempts < ${OUTBOX_DISPATCH_CONFIG.MAX_PUBLISH_ATTEMPTS}
        ORDER BY available_at ASC, created_at ASC
        LIMIT ${OUTBOX_DISPATCH_CONFIG.BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE outbox_events AS outbox
      SET
        status = 'PROCESSING',
        locked_at = date_trunc('milliseconds', NOW()),
        attempts = outbox.attempts + 1,
        updated_at = NOW()
      FROM candidates
      WHERE outbox.id = candidates.id
      RETURNING
        outbox.id,
        outbox.event_type AS "eventType",
        outbox.payload,
        outbox.attempts,
        outbox.locked_at AS "lockedAt"
    `;
  }

  private async markAsPublished(event: ClaimedOutboxEvent): Promise<boolean> {
    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        id: event.id,
        status: 'PROCESSING',
        lockedAt: event.lockedAt,
      },
      data: {
        status: 'PUBLISHED',
        publishedAt: new Date(),
        lockedAt: null,
        lastError: null,
      },
    });

    return result.count === 1;
  }

  private async schedulePublishRetry(
    event: ClaimedOutboxEvent,
  ): Promise<'retry' | 'failed' | 'lease-lost'> {
    const exhausted = event.attempts >= OUTBOX_DISPATCH_CONFIG.MAX_PUBLISH_ATTEMPTS;
    const delay = this.retryDelay(event.attempts);
    const result = await this.prisma.outboxEvent.updateMany({
      where: {
        id: event.id,
        status: 'PROCESSING',
        lockedAt: event.lockedAt,
      },
      data: {
        status: exhausted ? 'FAILED' : 'PENDING',
        availableAt: new Date(Date.now() + delay),
        lockedAt: null,
        lastError: 'Publication failed',
      },
    });

    if (result.count === 0) {
      this.logger.warn({ event: 'outbox.lease_lost', eventId: event.id, enqueued: false });
      return 'lease-lost';
    }

    if (exhausted) {
      this.logger.error({ event: 'outbox.failed', eventId: event.id, attempts: event.attempts });
      return 'failed';
    }

    this.logger.warn({
      event: 'outbox.retry_scheduled',
      eventId: event.id,
      attempts: event.attempts,
      delayMs: delay,
    });
    return 'retry';
  }

  private retryDelay(attempt: number): number {
    return Math.min(
      OUTBOX_DISPATCH_CONFIG.BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempt - 1),
      OUTBOX_DISPATCH_CONFIG.MAX_RETRY_DELAY_MS,
    );
  }
}
