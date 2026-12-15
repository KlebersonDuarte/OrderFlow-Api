export const NOTIFICATIONS_QUEUE = 'notifications';

export const NOTIFICATION_JOB_NAMES = {
  ORDER_CREATED: 'order.created',
  ORDER_STATUS_CHANGED: 'order.status-changed',
} as const;

export type OrderOutboxEventType = keyof typeof NOTIFICATION_JOB_NAMES;

export const OUTBOX_DISPATCH_CONFIG = {
  BATCH_SIZE: 25,
  LEASE_DURATION_MS: 30_000,
  MAX_PUBLISH_ATTEMPTS: 8,
  BASE_RETRY_DELAY_MS: 1_000,
  MAX_RETRY_DELAY_MS: 60_000,
  DEFAULT_POLL_INTERVAL_MS: 1_000,
} as const;
