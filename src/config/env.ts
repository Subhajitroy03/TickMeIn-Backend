import 'dotenv/config';
import { z } from 'zod';

const num = (def: number) => z.coerce.number().int().positive().default(def);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DB_DRIVER: z.enum(['neon', 'pg']).default('neon'),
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
  RATE_LIMIT_GLOBAL_PER_MIN: num(3000),
  RATE_LIMIT_LOGIN_MAX: num(10),
  RATE_LIMIT_LOGIN_WINDOW_MIN: num(15),
  RATE_LIMIT_CHECKIN_PER_MIN: num(120),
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
  corsOrigins: parsed.data.FRONTEND_URL.split(',').map((s) => s.trim()).filter(Boolean),
  isProd: parsed.data.NODE_ENV === 'production',
  isTest: parsed.data.NODE_ENV === 'test',
};
export type Env = typeof env;
