import 'dotenv/config';
import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.DB_DRIVER = 'pg';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/checkmein_test';
process.env.ADMIN_EMAIL = 'admin@checkmein.test';
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('AdminPass#12345', 4);
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-test-secret';
process.env.FRONTEND_URL = 'http://localhost:5173/';
process.env.BCRYPT_ROUNDS = '4';
process.env.LOG_LEVEL = 'silent';
// Never inherit real SMTP or Inngest credentials from .env during automated tests.
process.env.SMTP_HOST = '';
process.env.SMTP_TLS_REJECT_UNAUTHORIZED = 'true';
process.env.SMTP_USER = '';
process.env.SMTP_PASS = '';
process.env.SMTP_FROM = '';
process.env.SMTP_FROM_EMAIL = '';
process.env.INNGEST_EVENT_KEY = '';
process.env.INNGEST_SIGNING_KEY = '';
process.env.INNGEST_SIGNING_KEY_FALLBACK = '';
process.env.MAIL_DAILY_LIMIT = '500';
process.env.MAIL_RATE_LIMIT_PER_MINUTE = '60';
process.env.MAIL_MAX_RETRIES = '3';
process.env.MAIL_INVOCATION_BUDGET_MS = '45000';
