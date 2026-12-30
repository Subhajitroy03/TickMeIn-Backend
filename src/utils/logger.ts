import pino from 'pino';
import { env } from '../config/env';

const URL_CREDENTIALS_RE = /\b((?:postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?|https?):\/\/)([^/\s:@?#]+)(?::([^/\s@?#]*))?@/gi;
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const KV_SECRET_RE = /\b((?:connectionstring|database_url|test_database_url|password|passwd|pwd|secret|token|jwt_secret|smtp_pass|admin_password_hash|inngest_signing_key)\s*[:=]\s*)['"]?([^'"\s,;]+)['"]?/gi;

export function sanitizeSensitiveText(text: string): string {
  return text
    .replace(URL_CREDENTIALS_RE, '$1[REDACTED]@')
    .replace(BEARER_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, '$1[REDACTED]');
}

const SAFE_ERROR_STRING_FIELDS = [
  'code',
  'errno',
  'syscall',
  'severity',
  'schema',
  'table',
  'column',
  'dataType',
  'constraint',
  'routine',
] as const;

/**
 * Allowlist error serializer so driver/pool errors (which attach `err.client` containing
 * `config.connectionString`, `connectionParameters`, and credentials) can never be logged.
 */
export function serializeError(err: unknown, depth = 0, seen = new WeakSet<object>()): Record<string, unknown> {
  if (err === null || err === undefined) {
    return { type: 'Error', message: String(err) };
  }
  if (typeof err !== 'object') {
    return { type: typeof err, message: sanitizeSensitiveText(String(err)) };
  }
  if (seen.has(err)) {
    return { type: 'CircularError', message: '[Circular]' };
  }
  seen.add(err);

  const e = err as Record<string, unknown>;
  const out: Record<string, unknown> = {
    type: typeof e.name === 'string' && e.name ? e.name : err.constructor?.name || 'Error',
    message: sanitizeSensitiveText(typeof e.message === 'string' ? e.message : String(err)),
  };

  for (const field of SAFE_ERROR_STRING_FIELDS) {
    const val = e[field];
    if (typeof val === 'string' || typeof val === 'number') {
      out[field] = typeof val === 'string' ? sanitizeSensitiveText(val) : val;
    }
  }
  if (typeof e.status === 'number') out.status = e.status;
  if (typeof e.detail === 'string') out.detail = sanitizeSensitiveText(e.detail);
  if (typeof e.hint === 'string') out.hint = sanitizeSensitiveText(e.hint);
  if (typeof e.stack === 'string') out.stack = sanitizeSensitiveText(e.stack);
  if (e.cause !== undefined && depth < 3) {
    out.cause = serializeError(e.cause, depth + 1, seen);
  }
  return out;
}

const errorSerializer = (err: unknown) => serializeError(err);

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'tickmein-backend' },
  serializers: {
    err: errorSerializer,
    error: errorSerializer,
    releaseErr: errorSerializer,
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'authorization', '*.authorization',
      '*.password', '*.passwordHash', '*.password_hash', 'password', 'token', '*.token',
      '*.pass', '*.smtpPass', 'smtpPass', 'SMTP_PASS', 'auth.pass',
      'connectionString', '*.connectionString',
      'connectionParameters', '*.connectionParameters',
      'client', '*.client',
      'config', '*.config',
      'DATABASE_URL', '*.DATABASE_URL',
      'TEST_DATABASE_URL', '*.TEST_DATABASE_URL',
      'JWT_SECRET', '*.JWT_SECRET',
      'ADMIN_PASSWORD_HASH', '*.ADMIN_PASSWORD_HASH',
      'INNGEST_SIGNING_KEY', '*.INNGEST_SIGNING_KEY',
      'INNGEST_SIGNING_KEY_FALLBACK', '*.INNGEST_SIGNING_KEY_FALLBACK',
      'secret', '*.secret',
    ],
    censor: '[REDACTED]',
  },
});
