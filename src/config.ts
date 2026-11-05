import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');
const int = (def: number) => z.coerce.number().int().default(def);
/** Empty env values (`KEY=`) mean "not set". */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: int(4050),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  JWT_SECRET: z.string().min(32),
  /** 32 random bytes, base64: AES-256-GCM key for mailbox credentials. */
  CREDENTIALS_KEY: z
    .string()
    .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded'),
  /** HMAC key for open/click/unsubscribe tokens. */
  TRACKING_SECRET: z.string().min(32),
  APP_URL: z.string().url().default('http://localhost:3050'),
  /** Where recipients reach tracking and unsubscribe links. */
  PUBLIC_API_URL: z.string().url().default('http://localhost:4050'),
  CORS_ORIGINS: z.string().default('http://localhost:3050'),
  QUEUE_PREFIX: z.string().default('rq'),

  LLM_PROVIDER: z.enum(['mock', 'openai', 'anthropic']).default('mock'),
  OPENAI_API_KEY: optional(z.string()),
  OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
  ANTHROPIC_API_KEY: optional(z.string()),
  ANTHROPIC_MODEL: z.string().default('claude-opus-5-5'),

  CRM_PROVIDER: z.enum(['mock', 'hubspot', 'webhook']).default('mock'),
  HUBSPOT_TOKEN: optional(z.string()),
  CRM_WEBHOOK_URL: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  WEBHOOK_SIGNING_SECRET: z.string().default('dev-only-webhook-secret-change-me'),

  MX_PROVIDER: z.enum(['mock', 'dns']).default('mock'),

  SCHEDULER_INTERVAL_MS: int(60_000),
  SCHEDULER_BATCH: int(2000),
  INBOX_POLL_INTERVAL_MS: int(120_000),
  SENDER_CONCURRENCY: int(10),
  SENDER_GLOBAL_CONCURRENCY: int(20),
  SEND_LEASE_SECONDS: int(120),
  REPLY_SIMULATOR: bool.default(true),
  REPLY_SIM_INTERVAL_MS: int(15_000),
  REPLY_SIM_REPLY_RATE: z.coerce.number().min(0).max(1).default(0.08),
  REPLY_SIM_BOUNCE_RATE: z.coerce.number().min(0).max(1).default(0.02),
  REPLY_SIM_OOO_RATE: z.coerce.number().min(0).max(1).default(0.01),
  /** Seconds before a simulated reply arrives (randomised between min and max). */
  REPLY_SIM_MIN_DELAY_S: int(10),
  REPLY_SIM_MAX_DELAY_S: int(50),
  LOGIN_RATE_LIMIT_PER_MINUTE: int(10),
  /** Let webhooks and SMTP/IMAP reach private/loopback addresses (tests, a local mail catcher). */
  ALLOW_PRIVATE_URLS: bool.default(false),
  /** Bull Board at /admin/queues can look but not retry, clean or remove jobs (public demo). */
  QUEUE_BOARD_READ_ONLY: bool.default(false),
  /** BullMQ job lock and stalled-job check; a killed worker's jobs are redelivered after these. */
  WORKER_LOCK_MS: int(30_000),
  WORKER_STALLED_INTERVAL_MS: int(30_000),
  /** Chaos testing only: probability that a sender process SIGKILLs itself right after the
   * transport accepted an email and before it is recorded. Never set in production. */
  CHAOS_KILL_AFTER_SEND_RATE: z.coerce.number().min(0).max(1).default(0),
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment: ${issues}`);
  }
  const c = parsed.data;
  if (c.LLM_PROVIDER === 'openai' && !c.OPENAI_API_KEY)
    throw new Error('LLM_PROVIDER=openai needs OPENAI_API_KEY');
  if (c.LLM_PROVIDER === 'anthropic' && !c.ANTHROPIC_API_KEY)
    throw new Error('LLM_PROVIDER=anthropic needs ANTHROPIC_API_KEY');
  if (c.CRM_PROVIDER === 'hubspot' && !c.HUBSPOT_TOKEN)
    throw new Error('CRM_PROVIDER=hubspot needs HUBSPOT_TOKEN');
  if (c.CRM_PROVIDER === 'webhook' && !c.CRM_WEBHOOK_URL)
    throw new Error('CRM_PROVIDER=webhook needs CRM_WEBHOOK_URL');
  return c;
}

let cached: Config | undefined;

export function config(): Config {
  cached ??= load();
  return cached;
}

/** Tests change env between files; this forces a re-read. */
export function resetConfig(): void {
  cached = undefined;
}
