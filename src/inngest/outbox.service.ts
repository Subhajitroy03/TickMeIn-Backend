import crypto from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { db, type DbOrTx } from '../config/database';
import { outboxEvents, type OutboxEvent } from '../db/schema';
import { clock } from '../utils/clock';
import { logger } from '../utils/logger';
import { sendInngestEvents } from './client';
import type { MailEventName } from './events';

export interface EnqueueOutboxInput {
  aggregateType: string;
  aggregateId: string;
  eventName: MailEventName;
  eventVersion?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  nextAttemptAt?: Date;
  maxAttempts?: number;
}

/**
 * Inserts an outbox record inside the caller's PostgreSQL transaction.
 * Uses `idempotencyKey` uniqueness so duplicate enqueues within retries are no-ops.
 */
export async function enqueueOutboxEvent(tx: DbOrTx, input: EnqueueOutboxInput): Promise<OutboxEvent> {
  const now = clock.now();
  const [inserted] = await tx.insert(outboxEvents).values({
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    eventName: input.eventName,
    eventVersion: input.eventVersion ?? 'v1',
    idempotencyKey: input.idempotencyKey,
    payload: input.payload,
    status: 'PENDING',
    attempts: 0,
    maxAttempts: input.maxAttempts ?? 10,
    nextAttemptAt: input.nextAttemptAt ?? now,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoNothing({
    target: outboxEvents.idempotencyKey,
  }).returning();

  if (inserted) return inserted;

  const [existing] = await tx.select().from(outboxEvents)
    .where(eq(outboxEvents.idempotencyKey, input.idempotencyKey))
    .limit(1);
  return existing;
}

function outboxBackoffMs(nextAttemptCount: number): number {
  return Math.min(300_000, 5_000 * (2 ** Math.max(0, nextAttemptCount - 1)));
}

export interface OutboxDispatchSummary {
  claimed: number;
  published: number;
  failed: number;
  retried: number;
  publishedIds: string[];
}

/**
 * Claims pending (or stale PROCESSING) outbox events from PostgreSQL, publishes them
 * to Inngest with deterministic event IDs, and marks them PUBLISHED only after
 * Inngest acknowledges ingestion.
 */
export async function dispatchOutboxEvents(options: {
  ids?: string[];
  aggregateId?: string;
  limit?: number;
  includeFailed?: boolean;
  now?: Date;
} = {}): Promise<OutboxDispatchSummary> {
  const now = options.now ?? clock.now();
  const limit = Math.min(50, Math.max(1, options.limit ?? 20));
  const workerId = `outbox-${crypto.randomUUID()}`;
  const staleLockCutoff = new Date(now.getTime() - 60_000);

  if (options.includeFailed) {
    await db.update(outboxEvents).set({
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: now,
      lockedAt: null,
      lockedBy: null,
      updatedAt: now,
    }).where(and(
      eq(outboxEvents.status, 'FAILED'),
      ...(options.ids?.length ? [inArray(outboxEvents.id, options.ids)] : []),
      ...(options.aggregateId ? [eq(outboxEvents.aggregateId, options.aggregateId)] : []),
    ));
  }

  const claimed = await db.transaction(async (tx) => {
    const conds: SQL[] = [
      lt(outboxEvents.attempts, outboxEvents.maxAttempts),
      or(
        and(eq(outboxEvents.status, 'PENDING'), lte(outboxEvents.nextAttemptAt, now)),
        and(
          eq(outboxEvents.status, 'PROCESSING'),
          or(isNull(outboxEvents.lockedAt), lte(outboxEvents.lockedAt, staleLockCutoff)),
        ),
      )!,
    ];

    if (options.ids?.length) {
      conds.push(inArray(outboxEvents.id, options.ids));
    }
    if (options.aggregateId) {
      conds.push(eq(outboxEvents.aggregateId, options.aggregateId));
    }

    const candidates = await tx.select().from(outboxEvents)
      .where(and(...conds))
      .orderBy(asc(outboxEvents.nextAttemptAt), asc(outboxEvents.createdAt))
      .limit(limit)
      .for('update', { skipLocked: true });

    if (candidates.length === 0) return [] as OutboxEvent[];

    const staleReclaimedIds = candidates.filter((c) => c.status === 'PROCESSING').map((c) => c.id);
    if (staleReclaimedIds.length > 0) {
      await tx.update(outboxEvents).set({
        attempts: sql`${outboxEvents.attempts} + 1`,
      }).where(inArray(outboxEvents.id, staleReclaimedIds));
    }

    return tx.update(outboxEvents).set({
      status: 'PROCESSING',
      lockedAt: now,
      lockedBy: workerId,
      updatedAt: now,
    }).where(and(
      inArray(outboxEvents.id, candidates.map((c) => c.id)),
      lt(outboxEvents.attempts, outboxEvents.maxAttempts),
    )).returning();
  });

  if (claimed.length === 0) {
    return { claimed: 0, published: 0, failed: 0, retried: 0, publishedIds: [] };
  }

  let published = 0;
  let failed = 0;
  let retried = 0;
  const publishedIds: string[] = [];

  for (const row of claimed) {
    const attemptNow = clock.now();
    try {
      const sendRes = await sendInngestEvents([{
        id: row.idempotencyKey,
        name: row.eventName,
        v: row.eventVersion,
        data: row.payload,
        ts: row.createdAt.getTime(),
      }]);

      await db.update(outboxEvents).set({
        status: 'PUBLISHED',
        attempts: sql`${outboxEvents.attempts} + 1`,
        publishedAt: attemptNow,
        inngestEventIds: sendRes.ids,
        lockedAt: null,
        lockedBy: null,
        lastError: null,
        updatedAt: attemptNow,
      }).where(and(eq(outboxEvents.id, row.id), eq(outboxEvents.lockedBy, workerId)));

      published++;
      publishedIds.push(row.id);
    } catch (err) {
      const nextAttempts = row.attempts + 1;
      const exhausted = nextAttempts >= row.maxAttempts;
      const message = err instanceof Error ? err.message.slice(0, 500) : 'Outbox publish failed';
      const nextAttemptAt = new Date(attemptNow.getTime() + outboxBackoffMs(nextAttempts));

      logger.warn({
        outboxId: row.id,
        eventName: row.eventName,
        aggregateId: row.aggregateId,
        attempts: nextAttempts,
        exhausted,
        err: message,
      }, 'Failed to publish outbox event to Inngest');

      await db.update(outboxEvents).set({
        status: exhausted ? 'FAILED' : 'PENDING',
        attempts: nextAttempts,
        nextAttemptAt,
        lockedAt: null,
        lockedBy: null,
        lastError: message,
        updatedAt: attemptNow,
      }).where(and(eq(outboxEvents.id, row.id), eq(outboxEvents.lockedBy, workerId)));

      if (exhausted) failed++;
      else retried++;
    }
  }

  return {
    claimed: claimed.length,
    published,
    failed,
    retried,
    publishedIds,
  };
}

/**
 * Best-effort immediate dispatch right after a DB transaction commits.
 * Any failure leaves the outbox row PENDING for scheduled recovery.
 */
export async function tryDispatchOutboxNow(ids: string[]): Promise<OutboxDispatchSummary | null> {
  if (ids.length === 0) return null;
  try {
    return await dispatchOutboxEvents({ ids, limit: ids.length });
  } catch (err) {
    logger.warn({ ids, err }, 'Immediate outbox dispatch failed; leaving for scheduled retry');
    return null;
  }
}
