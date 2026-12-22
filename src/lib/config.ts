import { z } from 'zod';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().default(5127),
  PUBLIC_API_URL: z.string().default('http://localhost:5127'),
  PUBLIC_WEB_URL: z.string().default('http://localhost:5128'),
  PAYOUTS_URL: z.string().default('http://localhost:5129'),
  DATABASE_URL: z.string().default('postgres://haulway:haulway@localhost:5432/haulway'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).default(10),
  LOG_LEVEL: z.string().default('info'),
  CORS_ORIGINS: z.string().default('http://localhost:5128'),

  SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .default(24 * 14),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().default(45),
  INVITE_TTL_DAYS: z.coerce.number().int().default(7),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().default(600),

  QUOTE_TTL_MINUTES: z.coerce.number().int().default(15),
  OFFER_TTL_SECONDS: z.coerce.number().int().default(45),
  DISPATCH_RADIUS_M: z.coerce.number().int().default(6000),
  DISPATCH_MAX_ROUNDS: z.coerce.number().int().default(6),
  DISPATCH_BATCH_SIZE: z.coerce.number().int().default(3),
  RIDER_MAX_ACTIVE_ORDERS: z.coerce.number().int().default(3),
  LOCATION_STALE_SECONDS: z.coerce.number().int().default(180),
  FREE_WAITING_MINUTES: z.coerce.number().int().default(10),
  MAX_DELIVERY_ATTEMPTS: z.coerce.number().int().default(3),
  FREE_CANCEL_MINUTES: z.coerce.number().int().default(5),

  PAYMENTS_PROVIDER: z.enum(['paylink', 'mobicash']).default('paylink'),
  PAYLINK_BASE_URL: z.string().default('http://localhost:5127/_dev/paylink'),
  PAYLINK_SECRET: z.string().default('paylink_test_secret'),
  PAYLINK_TIMEOUT_MS: z.coerce.number().int().default(8_000),
  MOBICASH_BASE_URL: z.string().default('http://localhost:5127/_dev/mobicash'),
  MOBICASH_SECRET: z.string().default('mobicash_test_secret'),
  FAKE_PROVIDER_DELAY_MS: z.coerce.number().int().default(1_500),

  SERVICE_TOKEN: z.string().default('dev-service-token'),
  PAYOUTS_SIGNING_SECRET: z.string().default('dev-payouts-secret'),
  SIGNATURE_TOLERANCE_SECONDS: z.coerce.number().int().default(300),

  WEBHOOK_TIMEOUT_MS: z.coerce.number().int().default(6_000),
  WEBHOOK_MAX_ATTEMPTS: z.coerce.number().int().default(8),
  WEBHOOK_DISABLE_AFTER: z.coerce.number().int().default(25),

  WORKER_CONCURRENCY: z.coerce.number().int().default(4),
  WORKER_POLL_MS: z.coerce.number().int().default(500),
  JOB_LOCK_TIMEOUT_SECONDS: z.coerce.number().int().default(120),
  INLINE_WORKER: bool.default(false),

  VAT_BPS_NG: z.coerce.number().int().default(750),
  VAT_BPS_GH: z.coerce.number().int().default(1_500),
  VAT_BPS_KE: z.coerce.number().int().default(1_600),
  INVOICE_DUE_DAYS: z.coerce.number().int().default(14),

  DEV_TOOLS: bool.default(true),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.')}: ${i.message}`)
      .join('\n  ');
    throw new Error(`Invalid configuration:\n  ${details}`);
  }
  return parsed.data;
}

export const config = loadConfig();
