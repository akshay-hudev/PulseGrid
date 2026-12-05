import { z } from 'zod';

/**
 * Runtime configuration, validated once at startup. Anything missing or malformed
 * aborts the process with a readable message instead of failing on first use.
 */

const ROLES = ['api', 'worker', 'reconciler'] as const;
export type ProcessRole = (typeof ROLES)[number];

const booleanFromString = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const commaList = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

const configSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    PROCESS_ROLES: commaList
      .pipe(z.array(z.enum(ROLES)).min(1, 'at least one role is required'))
      .default(['api']),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),

    API_INTERNAL_SECRET: z.string().min(32, 'must be at least 32 characters'),
    CORS_ORIGINS: commaList.pipe(z.array(z.url())).default(['http://localhost:3000']),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(1),
    API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(120),
    BODY_LIMIT: z.string().regex(/^\d+(kb|mb)$/).default('1mb'),

    EMAIL_QUEUE_NAME: z.string().min(1).default('pulsegrid-email'),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(10),
    JOB_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),

    /** Rolling window used by the send-slot allocator. Only lowered for tests and load tests. */
    RATE_WINDOW_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(3_600_000),
    /** How long a SENDING claim is trusted before the row is considered abandoned. */
    SENDING_LEASE_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(120_000),
    RECONCILE_INTERVAL_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
    SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(20_000),

    DELIVERY_TRANSPORT: z.enum(['smtp', 'http-gateway']).default('smtp'),
    /** sandbox: mail may only go to an SMTP host listed in SANDBOX_SMTP_HOSTS. */
    DELIVERY_MODE: z.enum(['sandbox', 'live']).default('sandbox'),
    /** Hosts that capture mail instead of relaying it (Ethereal, local sinks). */
    SANDBOX_SMTP_HOSTS: commaList.default(['smtp.ethereal.email', 'localhost', '127.0.0.1', 'mailpit']),
    DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
    SMTP_HOST: z.string().min(1).optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65_535).default(587),
    SMTP_SECURE: booleanFromString.default(false),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_GATEWAY_URL: z.url().optional(),

    DEMO_LOGIN_ENABLED: booleanFromString.default(false),
    DEMO_MAX_RECIPIENTS: z.coerce.number().int().min(1).max(1_000).default(25),
    /** Pending (not yet sent) emails the shared demo account may hold at once. */
    DEMO_MAX_OPEN_EMAILS: z.coerce.number().int().min(1).max(100_000).default(100),
    DEMO_LOGINS_PER_HOUR_PER_IP: z.coerce.number().int().min(1).max(1_000).default(10),
    DEMO_RETENTION_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  })
  .superRefine((config, context) => {
    const runsWorker = config.PROCESS_ROLES.includes('worker');
    if (runsWorker && config.DELIVERY_TRANSPORT === 'smtp' && !config.SMTP_HOST) {
      context.addIssue({ code: 'custom', path: ['SMTP_HOST'], message: 'required when DELIVERY_TRANSPORT=smtp' });
    }
    if (runsWorker && config.DELIVERY_TRANSPORT === 'http-gateway' && !config.SMTP_GATEWAY_URL) {
      context.addIssue({
        code: 'custom',
        path: ['SMTP_GATEWAY_URL'],
        message: 'required when DELIVERY_TRANSPORT=http-gateway',
      });
    }
    if (
      runsWorker &&
      config.DELIVERY_MODE === 'sandbox' &&
      config.DELIVERY_TRANSPORT === 'smtp' &&
      config.SMTP_HOST &&
      !config.SANDBOX_SMTP_HOSTS.includes(config.SMTP_HOST)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['SMTP_HOST'],
        message: `DELIVERY_MODE=sandbox only allows these hosts: ${config.SANDBOX_SMTP_HOSTS.join(', ')}`,
      });
    }
    if (config.NODE_ENV === 'production' && config.CORS_ORIGINS.some((origin) => origin.includes('localhost'))) {
      context.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'localhost origins are not allowed in production' });
    }
    if (config.SENDING_LEASE_MS <= config.DELIVERY_TIMEOUT_MS) {
      context.addIssue({
        code: 'custom',
        path: ['SENDING_LEASE_MS'],
        message: 'must be longer than DELIVERY_TIMEOUT_MS so a live send is never treated as abandoned',
      });
    }
  });

export type Config = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  public constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  // Empty strings from .env templates are treated as "not set".
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined && value !== ''),
  );
  const result = configSchema.safeParse(cleaned);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }
  return result.data;
}
