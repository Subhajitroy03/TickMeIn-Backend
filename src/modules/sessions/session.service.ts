import { and, eq, lte, sql } from 'drizzle-orm';
import { db, type DbOrTx, type Tx } from '../../config/database';
import { counterSessions, counters } from '../../db/schema';
import { clock } from '../../utils/clock';

export type SessionEndReason =
  | 'USER_LOGOUT' | 'COUNTER_DISABLED' | 'PASSWORD_RESET' | 'SUPERSEDED' | 'EXPIRED';

/**
 * Lock-ordering rule (prevents deadlocks with the check-in transaction, which locks counter -> session):
 * every code path that mutates sessions locks the counter row FIRST via lockCounter().
 */
export async function lockCounter(tx: Tx, counterUuid: string) {
  const [c] = await tx.select().from(counters).where(eq(counters.id, counterUuid)).for('update');
  return c;
}

/** live_status = ACTIVE iff at least one non-expired ACTIVE session exists. */
export async function refreshLiveStatus(tx: DbOrTx, counterUuid: string, now = clock.now()) {
  await tx
    .update(counters)
    .set({
      liveStatus: sql`(CASE WHEN EXISTS (
        SELECT 1 FROM counter_sessions s
        WHERE s.counter_id = ${counterUuid} AND s.status = 'ACTIVE' AND s.expires_at > ${now}
      ) THEN 'ACTIVE' ELSE 'INACTIVE' END)::live_status`,
    })
    .where(eq(counters.id, counterUuid));
}

/** Lazily flips overdue ACTIVE sessions to EXPIRED (no timers; serverless-safe). */
export async function expireCounterSessions(tx: DbOrTx, counterUuid: string, now = clock.now()) {
  return tx
    .update(counterSessions)
    .set({ status: 'EXPIRED', endReason: 'EXPIRED' })
    .where(and(eq(counterSessions.counterId, counterUuid), eq(counterSessions.status, 'ACTIVE'), lte(counterSessions.expiresAt, now)))
    .returning({ id: counterSessions.id });
}

/** Ends ACTIVE sessions (all, or one by id). Caller must hold the counter lock and refresh live status. */
export async function endSessions(
  tx: DbOrTx,
  counterUuid: string,
  opts: { reason: SessionEndReason; now?: Date; sessionId?: string },
) {
  const now = opts.now ?? clock.now();
  await expireCounterSessions(tx, counterUuid, now);
  const conds = [eq(counterSessions.counterId, counterUuid), eq(counterSessions.status, 'ACTIVE')];
  if (opts.sessionId) conds.push(eq(counterSessions.id, opts.sessionId));
  return tx
    .update(counterSessions)
    .set({ status: 'LOGGED_OUT', logoutAt: now, endReason: opts.reason })
    .where(and(...conds))
    .returning({ id: counterSessions.id });
}

/** Expire overdue sessions across all counters and correct live_status. Called before admin reads. */
export async function sweepExpiredSessions(now = clock.now()) {
  const overdue = await db
    .selectDistinct({ counterId: counterSessions.counterId })
    .from(counterSessions)
    .where(and(eq(counterSessions.status, 'ACTIVE'), lte(counterSessions.expiresAt, now)));
  const ids = overdue.map((r) => r.counterId).sort();
  for (const id of ids) {
    await db.transaction(async (tx) => {
      await lockCounter(tx, id);
      await expireCounterSessions(tx, id, now);
      await refreshLiveStatus(tx, id, now);
    });
  }
  // Safety net: any counter marked ACTIVE with no valid session is corrected.
  await db.execute(sql`
    UPDATE counters SET live_status = 'INACTIVE'
    WHERE live_status = 'ACTIVE' AND NOT EXISTS (
      SELECT 1 FROM counter_sessions s WHERE s.counter_id = counters.id AND s.status = 'ACTIVE' AND s.expires_at > ${now})`);
  return ids.length;
}
