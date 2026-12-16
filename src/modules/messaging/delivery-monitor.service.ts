import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MessagingOperationsService } from './messaging-operations.service';
import { AlertWebhook } from './alert-webhook.service';

@Injectable()
export class DeliveryMonitor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DeliveryMonitor.name);
  private readonly active = new Set<string>();
  private timer?: ReturnType<typeof globalThis.setInterval>;
  private running = false;

  constructor(
    private readonly operations: MessagingOperationsService,
    private readonly config: ConfigService,
    private readonly webhook: AlertWebhook,
  ) {}

  onModuleInit() {
    const interval = this.config.getOrThrow<number>('MESSAGING_MONITOR_INTERVAL_MS');
    if (!interval) return;
    this.timer = globalThis.setInterval(() => void this.check(), interval);
    this.timer.unref();
  }

  onModuleDestroy() {
    globalThis.clearInterval(this.timer);
  }

  async check() {
    if (this.running) {
      this.open('MONITOR_STALLED');
      return;
    }
    this.running = true;
    try {
      const { alerts, observedAt } = await this.operations.overview();
      for (const code of alerts) this.open(code);
      if (
        alerts.includes('DELIVERY_OVERDUE') &&
        this.config.getOrThrow<boolean>('OUTBOX_DISPATCHER_ENABLED')
      ) {
        const count = await this.operations.recoverMissingJobs(observedAt);
        if (count) this.logger.warn({ event: 'messaging.jobs_recovered', count });
      }
      for (const code of this.active) {
        if (!alerts.includes(code)) {
          this.active.delete(code);
          this.logger.log({ event: 'messaging.alert_resolved', code });
          void this.webhook.publish(code, 'resolved');
        }
      }
    } catch {
      this.open('MONITOR_FAILED');
    } finally {
      this.running = false;
    }
  }

  private open(code: string) {
    if (this.active.has(code)) return;
    this.active.add(code);
    this.logger.warn({ event: 'messaging.alert_opened', code });
    void this.webhook.publish(code, 'opened');
  }
}
