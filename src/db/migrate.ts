/**
 * Runs pending SQL migrations. Executed manually (npm run db:migrate), never on request paths.
 * Needs only DATABASE_URL (and optionally DB_DRIVER=pg for a local Postgres).
 */
import 'dotenv/config';
import path from 'node:path';
import ws from 'ws';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const folder = path.resolve(__dirname, 'migrations');
  if ((process.env.DB_DRIVER ?? 'neon') === 'pg') {
    const { Pool } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { migrate } = await import('drizzle-orm/node-postgres/migrator');
    const pool = new Pool({ connectionString: url });
    await migrate(drizzle(pool), { migrationsFolder: folder });
    await pool.end();
  } else {
    const { Pool, neonConfig } = await import('@neondatabase/serverless');
    const { drizzle } = await import('drizzle-orm/neon-serverless');
    const { migrate } = await import('drizzle-orm/neon-serverless/migrator');
    neonConfig.webSocketConstructor = ws;
    const pool = new Pool({ connectionString: url });
    await migrate(drizzle(pool), { migrationsFolder: folder });
    await pool.end();
  }
  console.log('Migrations applied.');
}

main().catch((e) => {
  const raw = e instanceof Error ? e.message : String(e);
  const safeMsg = raw.replace(/\b(postgres(?:ql)?:\/\/)([^/\s:@?#]+)(?::([^/\s@?#]*))?@/gi, '$1[REDACTED]@');
  const code = e && typeof e === 'object' && 'code' in e ? (e as { code?: unknown }).code : undefined;
  console.error('Migration failed:', { message: safeMsg, ...(code !== undefined ? { code } : {}) });
  process.exit(1);
});
