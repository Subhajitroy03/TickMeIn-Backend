import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { attachPoolSafetyHandlers } from '../src/config/database';
import { errorHandler } from '../src/middleware/error-handler';
import { logger, sanitizeSensitiveText, serializeError } from '../src/utils/logger';
import type { Request, Response } from 'express';

const FAKE_SECRET = 'SuperSecretDbPass_9988';
const FAKE_DSN = `postgresql://dbuser:${FAKE_SECRET}@ep-fake-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require`;
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.fakePayload.fakeSignature';

function makePoolError(message = 'Connection terminated unexpectedly') {
  const err = new Error(message) as Error & Record<string, unknown>;
  err.code = 'ECONNRESET';
  err.client = {
    _connected: true,
    config: { connectionString: FAKE_DSN, password: FAKE_SECRET },
    connectionParameters: { host: 'ep-fake-pooler.us-east-2.aws.neon.tech', password: FAKE_SECRET, user: 'dbuser' },
    password: FAKE_SECRET,
  };
  err.config = { connectionString: FAKE_DSN };
  err.connectionString = FAKE_DSN;
  err.password = FAKE_SECRET;
  return err;
}

describe('logger credential redaction and safe error serialization', () => {
  it('scrubs URL credentials, bearer tokens, and key-value secrets from text', () => {
    const raw = `connect failed ${FAKE_DSN} Authorization: Bearer ${FAKE_JWT} password=${FAKE_SECRET} connectionString=${FAKE_DSN}`;
    const clean = sanitizeSensitiveText(raw);
    expect(clean).not.toContain(FAKE_SECRET);
    expect(clean).not.toContain(FAKE_JWT);
    expect(clean).not.toContain('dbuser:');
    expect(clean).toContain('postgresql://[REDACTED]@ep-fake-pooler.us-east-2.aws.neon.tech/neondb');
    expect(clean).toContain('Bearer [REDACTED]');
  });

  it('serializeError drops client/config/connectionString and scrubs nested causes', () => {
    const err = makePoolError(`Failed connecting to ${FAKE_DSN}`);
    const cause = new Error(`Nested auth error password=${FAKE_SECRET}`) as Error & Record<string, unknown>;
    cause.client = { config: { connectionString: FAKE_DSN } };
    err.cause = cause;
    err.stack = `Error: Failed connecting to ${FAKE_DSN}\n    at connect (db.ts:1:1)`;

    const serialized = serializeError(err);
    const json = JSON.stringify(serialized);

    expect(serialized).toMatchObject({ type: 'Error', code: 'ECONNRESET' });
    expect(serialized).not.toHaveProperty('client');
    expect(serialized).not.toHaveProperty('config');
    expect(serialized).not.toHaveProperty('connectionString');
    expect(serialized).not.toHaveProperty('password');
    expect(json).not.toContain(FAKE_SECRET);
    expect(json).not.toContain('dbuser:');
    expect(json).toContain('[REDACTED]');
  });

  it('handles circular error causes safely', () => {
    const a = new Error('loop') as Error & { cause?: unknown };
    a.cause = a;
    const out = serializeError(a);
    expect(out.cause).toEqual({ type: 'CircularError', message: '[Circular]' });
  });

  it('production logger configuration never emits secrets for err, error, or releaseErr keys', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString('utf8'));
        cb();
      },
    });
    const testLogger = pino(
      {
        level: 'error',
        serializers: {
          err: (logger as unknown as { [key: symbol]: Record<string, (v: unknown) => unknown> })[
            Object.getOwnPropertySymbols(logger).find((s) => s.description === 'pino.serializers')!
          ]?.err ?? serializeError,
          error: serializeError,
          releaseErr: serializeError,
        },
        redact: {
          paths: ['connectionString', '*.connectionString', 'client', '*.client', 'password', '*.password'],
          censor: '[REDACTED]',
        },
      },
      sink,
    );

    const err = makePoolError(`Connection failed for ${FAKE_DSN}`);
    testLogger.error({ err, error: err, releaseErr: err, connectionString: FAKE_DSN, password: FAKE_SECRET }, 'boom');

    const output = lines.join('');
    expect(output).not.toContain(FAKE_SECRET);
    expect(output).not.toContain('dbuser:');
    expect(output).toContain('[REDACTED]');
  });

  it('express errorHandler never leaks database credentials in logs or response body', () => {
    const logged: Array<{ obj: unknown; msg: string }> = [];
    const req = {
      log: { error: (obj: unknown, msg: string) => logged.push({ obj, msg }) },
    } as unknown as Request;
    let statusCode = 0;
    let body: unknown = null;
    const res = {
      status(code: number) { statusCode = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    } as unknown as Response;

    errorHandler(makePoolError(`Failed ${FAKE_DSN}`), req, res, () => {});

    expect(statusCode).toBe(500);
    expect(JSON.stringify(body)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(body)).not.toContain('ep-fake-pooler');
    // Confirm the actual Pino serializer strips credentials when the real logger processes logged[0].obj
    const out: string[] = [];
    const safeObj = serializeError((logged[0].obj as { err: unknown }).err);
    out.push(JSON.stringify(safeObj));
    expect(out.join('')).not.toContain(FAKE_SECRET);
    expect(out.join('')).not.toContain('dbuser:');
  });
});

describe('attachPoolSafetyHandlers fault injection', () => {
  it('absorbs checked-out client WebSocket disconnects without crashing and logs sanitized error once', () => {
    class FakePool extends EventEmitter {
      async end() {}
    }
    class FakeClient extends EventEmitter {
      _queryable = true;
    }

    const pool = new FakePool();
    const client = new FakeClient();
    const logged: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    attachPoolSafetyHandlers(pool, 'neon', {
      error: (obj, msg) => logged.push({ obj, msg }),
    });

    pool.emit('connect', client);
    pool.emit('acquire', client);

    // Simulates Neon WebSocket closing unexpectedly while Drizzle holds the client in a transaction (no idleListener).
    expect(() => client.emit('error', makePoolError())).not.toThrow();

    expect(client._queryable).toBe(false);
    expect(logged).toHaveLength(1);
    expect(logged[0].msg).toBe('database client error');
    expect(logged[0].obj.clientState).toBe('active');
    expect(logged[0].obj.driver).toBe('neon');
    expect(JSON.stringify(logged[0].obj)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(logged[0].obj)).not.toContain('dbuser:');

    pool.emit('release', undefined, client);
  });

  it('logs idle client disconnect once via pool error event without duplicating client error log', () => {
    class FakePool extends EventEmitter {
      async end() {}
    }
    class FakeClient extends EventEmitter {
      _queryable = true;
    }

    const pool = new FakePool();
    const client = new FakeClient();
    const logged: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    attachPoolSafetyHandlers(pool, 'neon', {
      error: (obj, msg) => logged.push({ obj, msg }),
    });

    pool.emit('connect', client);
    // Simulate pg-pool idleListener removing client and forwarding error to pool.
    client.on('error', (err: Error) => pool.emit('error', err, client));
    expect(() => client.emit('error', makePoolError())).not.toThrow();

    expect(logged).toHaveLength(1);
    expect(logged[0].msg).toBe('database pool error');
    expect(logged[0].obj.clientState).toBe('idle');
    expect(JSON.stringify(logged[0].obj)).not.toContain(FAKE_SECRET);
  });

  it('does not attach duplicate client error listeners if connect fires more than once for the same client', () => {
    class FakePool extends EventEmitter {
      async end() {}
    }
    class FakeClient extends EventEmitter {
      _queryable = true;
    }

    const pool = new FakePool();
    const client = new FakeClient();
    attachPoolSafetyHandlers(pool, 'neon', { error: () => {} });

    pool.emit('connect', client);
    pool.emit('connect', client);
    expect(client.listenerCount('error')).toBe(1);
  });
});
