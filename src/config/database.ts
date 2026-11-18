import { Pool as NeonPool, neonConfig } from '@neondatabase/serverless';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import ws from 'ws';
import * as schema from '../db/schema';
import { env } from './env';
import { logger } from '../utils/logger';

/**
 * Both drivers expose the same Drizzle query-builder API, so the rest of the code is typed against one shape.
 * - neon: @neondatabase/serverless WebSocket Pool (supports interactive transactions; used on Vercel/production)
 * - pg:   node-postgres, only for a local/CI Postgres where Neon's WebSocket proxy is not available
 */
export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

interface Closable { end(): Promise<void> }
let closable: Closable;

function createDb(): Db {
  if (env.DB_DRIVER === 'pg') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Pool } = require('pg');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { drizzle } = require('drizzle-orm/node-postgres');
    const pool = new Pool({ connectionString: env.DATABASE_URL, max: env.DB_POOL_MAX ?? 10 });
    pool.on('error', (err: Error) => logger.error({ err }, 'pg pool error'));
    closable = pool;
    return drizzle(pool, { schema });
  }
  neonConfig.webSocketConstructor = ws;
  const pool = new NeonPool({ connectionString: env.DATABASE_URL, max: env.DB_POOL_MAX ?? 5 });
  pool.on('error', (err: Error) => logger.error({ err }, 'neon pool error'));
  closable = pool;
  return drizzleNeon(pool, { schema }) as unknown as Db;
}

export const db: Db = createDb();
export const closeDb = () => closable.end();
