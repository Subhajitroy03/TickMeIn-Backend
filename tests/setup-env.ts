import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.DB_DRIVER = 'pg';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/kratu_test';
process.env.ADMIN_EMAIL = 'admin@kratu.test';
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('AdminPass#12345', 4);
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-test-secret';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.BCRYPT_ROUNDS = '4';
process.env.LOG_LEVEL = 'silent';
process.env.RATE_LIMIT_GLOBAL_PER_MIN = '100000';
process.env.RATE_LIMIT_LOGIN_MAX = '1000';
process.env.RATE_LIMIT_CHECKIN_PER_MIN = '100000';
