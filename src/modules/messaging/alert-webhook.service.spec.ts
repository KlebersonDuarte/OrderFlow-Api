import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AlertWebhook } from './alert-webhook.service';

const secret = 'https://alerts.example.test/private-url?token=secret';
function create(url = secret, mode = 'production') {
  return new AlertWebhook(new ConfigService({ NODE_ENV: mode, ALERT_WEBHOOK_URL: url }));
}

describe('Alert webhook', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('stays off for tests and unconfigured instances', async () => {
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    await create('').publish('QUEUE_PAUSED', 'opened');
    await create(secret, 'test').publish('QUEUE_PAUSED', 'opened');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    'invalid',
    'http://localhost',
    'https://user:pass@example.test',
    'https://example.test/#token',
  ])('rejects an unsafe destination without echoing it', (url) => {
    expect(() => create(url)).toThrow(
      /^ALERT_WEBHOOK_URL must be an HTTPS URL without user info or a fragment$/,
    );
  });

  it('reuses the delivery ID and only sends operational metadata on transient errors', async () => {
    vi.useFakeTimers();
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error(secret))
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('fetch', send);
    const sent = create().publish('MONITOR_FAILED', 'opened');
    await vi.advanceTimersByTimeAsync(1600);
    await sent;
    expect(send).toHaveBeenCalledTimes(3);
    const [url, options] = send.mock.calls[0];
    expect(url).toBe(secret);
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'error',
      signal: expect.any(globalThis.AbortSignal),
    });
    expect(JSON.parse(options.body)).toEqual({
      service: 'orderflow-api',
      id: options.headers['Idempotency-Key'],
      timestamp: expect.any(String),
      code: 'MONITOR_FAILED',
      state: 'opened',
    });
    expect(send.mock.calls[2][1].body).toBe(options.body);
  });

  it('does not retry a rejected credential or log the response', async () => {
    const send = vi.fn().mockResolvedValue({ status: 401, statusText: secret });
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', send);
    await create().publish('OUTBOX_FAILED', 'opened');
    expect(send).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith({
      event: 'messaging.webhook_failed',
      code: 'OUTBOX_FAILED',
      state: 'opened',
      id: expect.any(String),
    });
  });

  it('sends a pending resolution after the opening retry finishes', async () => {
    vi.useFakeTimers();
    const send = vi.fn().mockResolvedValueOnce({ status: 429 }).mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', send);
    const webhook = create();
    const sent = webhook.publish('QUEUE_PAUSED', 'opened');
    await webhook.publish('QUEUE_PAUSED', 'resolved');
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(600);
    await sent;
    expect(send.mock.calls.map(([, o]) => JSON.parse(o.body).state)).toEqual([
      'opened',
      'opened',
      'resolved',
    ]);
  });
});
