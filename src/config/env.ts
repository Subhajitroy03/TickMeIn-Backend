import 'dotenv/config';
import { z } from 'zod';
import { isValidTimezone } from '../utils/time';

const num = (def: number) => z.coerce.number().int().positive().default(def);
const boolFlag = (def: boolean) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : typeof v === 'string' ? v.trim().toLowerCase() : v),
    z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
      .transform((v) => v === true || v === 'true' || v === '1')
      .default(def),
  );

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DB_DRIVER: z.enum(['neon', 'pg']).default('neon'),
  DB_POOL_MAX: z.coerce.number().int().positive().optional(),
  ADMIN_EMAIL: z.string().email(),
  ADMIN_PASSWORD_HASH: z
    .string()
    .regex(/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/, 'ADMIN_PASSWORD_HASH must be a bcrypt hash (run: npm run hash-password)'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  FRONTEND_URL: z.string().default(''),
  ADMIN_JWT_EXPIRES_IN: z.string().regex(/^\d+[smhd]$/, 'Use a number plus s, m, h or d (e.g. 8h)').default('8h'),
  COUNTER_SESSION_TTL_HOURS: num(14),
  DUPLICATE_LOGIN_POLICY: z.enum(['reject', 'replace']).default('reject'),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  MAX_UPLOAD_MB: num(5),
  MAX_IMPORT_ROWS: num(5000),
  IMPORT_PREVIEW_TTL_MINUTES: num(60),
  MAIL_DAILY_LIMIT: num(500),
  MAIL_RATE_LIMIT_PER_MINUTE: num(60),
  MAIL_BATCH_SIZE: num(10),
  MAIL_MAX_RETRIES: num(3),
  MAIL_MAX_CONNECTIONS: num(1),
  MAIL_TIMEZONE: z.string().trim().refine(isValidTimezone, 'Unknown IANA timezone').default('Asia/Kolkata'),
  MAIL_LEASE_SECONDS: num(45),
  MAIL_INVOCATION_BUDGET_MS: num(20000),
  SMTP_HOST: z.string().trim().default(''),
  SMTP_PORT: num(587),
  SMTP_SECURE: boolFlag(false),
  SMTP_TLS_REJECT_UNAUTHORIZED: boolFlag(true),
  SMTP_USER: z.string().trim().default(''),
  SMTP_PASS: z.string().default(''),
  SMTP_FROM: z.string().trim().default(''),
  SMTP_FROM_EMAIL: z.string().trim().default(''),
  SMTP_FROM_NAME: z.string().trim().default('Tickmein'),
  SMTP_REPLY_TO: z.string().trim().default(''),
  MAIL_STALE_CAMPAIGN_SECONDS: num(180),
  INNGEST_EVENT_KEY: z.string().trim().default(''),
  INNGEST_SIGNING_KEY: z.string().trim().default(''),
  INNGEST_SIGNING_KEY_FALLBACK: z.string().trim().default(''),
  INNGEST_BASE_URL: z.string().trim().default(''),
  INNGEST_ENV: z.string().trim().default(''),
  INNGEST_DEV: z.string().trim().default(''),
  CRON_SECRET: z.string().trim().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PORT: num(3000),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
  // Fail fast at cold start with a readable message (never prints secret values).
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

export const env = {
  ...parsed.data,
  corsOrigins: parsed.data.FRONTEND_URL.split(',').map((s) => s.trim()).filter(Boolean).map((origin) => {
    try {
      return new URL(origin).origin;
    } catch {
      return origin;
    }
  }),
  isProd: parsed.data.NODE_ENV === 'production',
  isTest: parsed.data.NODE_ENV === 'test',
};
export type Env = typeof env;
