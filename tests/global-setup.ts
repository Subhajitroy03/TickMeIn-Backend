import 'dotenv/config';
import path from 'node:path';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

/** Rebuilds the test database from the real migration files (so migrations themselves are exercised). */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/checkmein_test';
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;');
    await migrate(drizzle(pool), { migrationsFolder: path.resolve(__dirname, '../src/db/migrations') });
  } catch (err) {
    const e = err as { code?: string; errors?: Array<{ code?: string }> };
    const isConnRefused = e?.code === 'ECONNREFUSED' || e?.errors?.some((inner) => inner?.code === 'ECONNREFUSED');
    if (isConnRefused) {
      throw new Error(
        `Could not connect to test PostgreSQL database (${url.replace(/:[^:@]+@/, ':***@')}). ` +
        'Start a local PostgreSQL instance on port 5432 with database "checkmein_test", ' +
        'or set TEST_DATABASE_URL in .env / shell to a disposable PostgreSQL or Neon test branch URL.',
      );
    }
    throw err;
  } finally {
    await pool.end();
  }
}
