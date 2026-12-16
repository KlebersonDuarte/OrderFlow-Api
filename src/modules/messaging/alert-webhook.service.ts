import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { URL as NodeURL } from 'node:url';

type AlertState = 'opened' | 'resolved';

@Injectable()
export class AlertWebhook {
  private readonly logger = new Logger(AlertWebhook.name);
  private readonly endpoint?: string;
  private readonly running = new Set<string>();
  private readonly pending = new Map<string, AlertState>();

  constructor(config: ConfigService) {
    if (config.get('NODE_ENV') === 'test') return;
    const value = config.get<string>('ALERT_WEBHOOK_URL')?.trim();
    if (!value) return;
    const target = NodeURL.parse(value);
    if (
      !target ||
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      target.hash
    ) {
      throw new Error('ALERT_WEBHOOK_URL must be an HTTPS URL without user info or a fragment');
    }
    this.endpoint = target.href;
  }

  // Preserve ordering for each condition without blocking the delivery monitor.
  async publish(code: string, state: AlertState): Promise<void> {
    if (!this.endpoint) return;
    if (this.running.has(code)) {
      this.pending.set(code, state);
      return;
    }
    this.running.add(code);
    try {
      let next: AlertState | undefined = state;
      while (next) {
        const delivered = await this.send(this.endpoint, code, next);
        const latest: AlertState | undefined = this.pending.get(code);
        this.pending.delete(code);
        if (delivered && latest === next) break;
        next = latest;
      }
    } finally {
      this.running.delete(code);
    }
  }

  private async send(endpoint: string, code: string, state: AlertState) {
    const id = randomUUID();
    const body = JSON.stringify({
      id,
      service: 'orderflow-api',
      code,
      state,
      timestamp: new Date().toISOString(),
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await globalThis.fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': id },
          body,
          redirect: 'error',
          signal: globalThis.AbortSignal.timeout(3000),
        });
        await response.body?.cancel();
        if (response.ok) return true;
        if (response.status < 500 && response.status !== 429 && response.status !== 408) break;
      } catch {
        // Transport errors can include the secret URL. Only log the alert metadata.
      }
      if (attempt < 3)
        await new Promise((resolve) => globalThis.setTimeout(resolve, 500 * attempt));
    }
    this.logger.error({ event: 'messaging.webhook_failed', id, code, state });
    return false;
  }
}
