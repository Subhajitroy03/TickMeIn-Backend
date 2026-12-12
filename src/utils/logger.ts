import pino from 'pino';
import { env } from '../config/env';

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'tickmein-backend' },
  redact: {
    paths: [
      'req.headers.authorization',
      '*.password', '*.passwordHash', '*.password_hash', 'password', 'token',
      '*.pass', '*.smtpPass', 'smtpPass', 'SMTP_PASS', 'auth.pass',
    ],
    censor: '[REDACTED]',
  },
});
