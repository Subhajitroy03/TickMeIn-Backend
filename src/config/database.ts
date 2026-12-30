import { Pool as NeonPool, neonConfig } from '@neondatabase/serverless';
import { drizzle as drizzleNeon } from 'drizzle-orm/neon-serverless';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { EventEmitter } from 'node:events';
import ws from 'ws';
import * as schema from '../db/schema';
import { env } from './env';
import { logger, serializeError } from '../utils/logger';

/**
 * Both drivers expose the same Drizzle query-builder API, so the rest of the code is typed against one shape.
 * - neon: @neondatabase/serverless WebSocket Pool (supports interactive transactions; used on Vercel/production)
 * - pg:   node-postgres, only for a local/CI Postgres where Neon's WebSocket proxy is not available
 */
export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
export type DbOrTx = Db | Tx;

interface PoolLike extends EventEmitter {
  end(): Promise<void>;
}
interface ClientLike extends EventEmitter {
  _queryable?: boolean;
}
interface ErrorLogger {
  error(obj: Record<string, unknown>, msg: string): void;
}

const NEON_CONNECTION_TIMEOUT_MS = 20_000;

/**
 * Attaches safe error handlers to both the pool and every checked-out client.
 *
 * Why this is required for @neondatabase/serverless (and pg-pool):
 * When a client is checked out (e.g. inside Drizzle's `db.transaction()`), `Pool._acquireClient`
 * removes the pool's internal `idleListener` from that client, and Drizzle does not attach its
 * own `error` listener. If the underlying WebSocket drops unexpectedly while checked out,
 * `Client._handleErrorEvent` emits `'error'` with zero listeners, crashing the Node.js process.
 *
 * Idle client disconnects continue to be handled and logged once via `pool.on('error')` (which
 * also evicts the client from the pool). Checked-out client errors are logged once here without
 * serializing `err.client`, and `Client._handleErrorEvent` already marks `_queryable = false`
 * so the pool evicts the dead client on release.
 */
export function attachPoolSafetyHandlers(pool: PoolLike, driver: string, log: ErrorLogger = logger): void {
  const attachedClients = new WeakSet<ClientLike>();
  const activeClients = new WeakSet<ClientLike>();

  pool.on('connect', (client: ClientLike) => {
    if (!client || attachedClients.has(client)) return;
    attachedClients.add(client);
    client.on('error', (err: unknown) => {
      // Idle clients still have pg-pool's idleListener attached, which removes the client and emits pool 'error'.
      if (!activeClients.has(client)) return;
      client._queryable = false;
      log.error({ err: serializeError(err), driver, clientState: 'active' }, 'database client error');
    });
  });

  pool.on('acquire', (client: ClientLike) => {
    if (client) activeClients.add(client);
  });

  pool.on('release', (_err: unknown, client: ClientLike) => {
    if (client) activeClients.delete(client);
  });

  pool.on('remove', (client: ClientLike) => {
    if (client) activeClients.delete(client);
  });

  pool.on('error', (err: unknown) => {
    log.error({ err: serializeError(err), driver, clientState: 'idle' }, 'database pool error');
  });
}

let poolInstance: PoolLike;
let closingPromise: Promise<void> | null = null;

function createDb(): Db {
  if (env.DB_DRIVER === 'pg') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Pool } = require('pg');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { drizzle } = require('drizzle-orm/node-postgres');
    const pool = new Pool({ connectionString: env.DATABASE_URL, max: env.DB_POOL_MAX ?? 10 });
    attachPoolSafetyHandlers(pool, 'pg');
    poolInstance = pool;
    return drizzle(pool, { schema });
  }
  neonConfig.webSocketConstructor = ws;
  const pool = new NeonPool({
    connectionString: env.DATABASE_URL,
    max: env.DB_POOL_MAX ?? 5,
    connectionTimeoutMillis: NEON_CONNECTION_TIMEOUT_MS,
  });
  attachPoolSafetyHandlers(pool, 'neon');
  poolInstance = pool;
  return drizzleNeon(pool, { schema }) as unknown as Db;
}

export const db: Db = createDb();

export const closeDb = (): Promise<void> => {
  if (!closingPromise) {
    closingPromise = poolInstance.end();
  }
  return closingPromise;
};
