import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeliveryMonitor } from './delivery-monitor.service';
import { AlertWebhook } from './alert-webhook.service';
import { MessagingOperationsService } from './messaging-operations.service';

function setup(enabled = true, interval = 1000) {
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  const operations = { overview: vi.fn(), recoverMissingJobs: vi.fn().mockResolvedValue(1) };
  const config = new ConfigService({
    OUTBOX_DISPATCHER_ENABLED: enabled,
    MESSAGING_MONITOR_INTERVAL_MS: interval,
  });
  const webhook = new AlertWebhook(new ConfigService({ NODE_ENV: 'test' }));
  const publish = vi.spyOn(webhook, 'publish').mockResolvedValue(undefined);
  const monitor = new DeliveryMonitor(
    operations as unknown as MessagingOperationsService,
    config,
    webhook,
  );
  return { monitor, ...operations, warn, log, publish };
}

describe('Delivery monitor', () => {
  afterEach(() => vi.useRealTimers());
  it('deduplicates alerts, preserves them on failure and resolves after a good sample', async () => {
    const { monitor, overview, warn, log, publish } = setup();
    overview.mockResolvedValue({ alerts: ['QUEUE_PAUSED'] });
    await monitor.check();
    await monitor.check();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith('QUEUE_PAUSED', 'opened');
    overview.mockRejectedValueOnce(new Error('private text'));
    await monitor.check();
    expect(warn).toHaveBeenCalledWith({ event: 'messaging.alert_opened', code: 'MONITOR_FAILED' });
    expect(log).not.toHaveBeenCalled();
    overview.mockResolvedValue({ alerts: [] });
    await monitor.check();
    for (const code of ['QUEUE_PAUSED', 'MONITOR_FAILED']) {
      expect(log).toHaveBeenCalledWith({ event: 'messaging.alert_resolved', code });
      expect(publish).toHaveBeenCalledWith(code, 'resolved');
    }
  });

  it('checks scheduled samples once, never overlaps and stops on shutdown', async () => {
    vi.useFakeTimers();
    const { monitor, overview, warn, recoverMissingJobs } = setup();
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    overview.mockReturnValueOnce(pending);
    monitor.onModuleInit();
    await vi.advanceTimersByTimeAsync(2000);
    expect(overview).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith({ event: 'messaging.alert_opened', code: 'MONITOR_STALLED' });
    const observedAt = new Date();
    finish({ alerts: ['DELIVERY_OVERDUE'], observedAt });
    await vi.advanceTimersByTimeAsync(0);
    expect(recoverMissingJobs).toHaveBeenCalledWith(observedAt);
    expect(warn).toHaveBeenCalledWith({ event: 'messaging.jobs_recovered', count: 1 });
    monitor.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(2000);
    expect(overview).toHaveBeenCalledOnce();
  });

  it('honors disabled scheduling and does not requeue on a read-only instance', async () => {
    vi.useFakeTimers();
    const { monitor, overview, recoverMissingJobs } = setup(false, 0);
    monitor.onModuleInit();
    await vi.advanceTimersByTimeAsync(60000);
    expect(overview).not.toHaveBeenCalled();
    overview.mockResolvedValue({ alerts: ['DELIVERY_OVERDUE'] });
    await monitor.check();
    expect(recoverMissingJobs).not.toHaveBeenCalled();
  });
});
