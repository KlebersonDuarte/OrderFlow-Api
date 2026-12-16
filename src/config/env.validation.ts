import * as Joi from 'joi';

export const environmentSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PORT: Joi.number().port().default(3000),
  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  REDIS_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .required(),
  OUTBOX_DISPATCHER_ENABLED: Joi.boolean().default(true),
  OUTBOX_POLL_INTERVAL_MS: Joi.number().integer().min(100).default(1_000),
  MESSAGING_MONITOR_INTERVAL_MS: Joi.number()
    .integer()
    .min(1000)
    .max(3600000)
    .allow(0)
    .default(30000),
  MESSAGING_STALE_AFTER_MS: Joi.number().integer().min(1000).max(86400000).default(60000),
});
