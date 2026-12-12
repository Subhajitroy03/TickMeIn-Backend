import bcrypt from 'bcryptjs';

process.env.NODE_ENV = 'test';
process.env.DB_DRIVER = 'pg';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/checkmein_test';
process.env.ADMIN_EMAIL = 'admin@checkmein.test';
process.env.ADMIN_PASSWORD_HASH = bcrypt.hashSync('AdminPass#12345', 4);
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret-test-secret';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.BCRYPT_ROUNDS = '4';
process.env.LOG_LEVEL = 'silent';
