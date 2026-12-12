import { desc, eq, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../config/database';
import { checkinAttempts, events, type AttemptStatus } from '../../db/schema';
import { clock } from '../../utils/clock';
import { logger } from '../../utils/logger';

export interface AttemptInput {
  status: AttemptStatus;
  submittedOrderId?: string | null;
  submittedScanId?: string | null;
  attendeeId?: string | null;
  eventId?: string | null;
  counterId?: string | null;
  sessionId?: string | null;
  operatorName?: string | null;
  deviceId?: string | null;
  counterIdentifier?: string | null;
  eventStatus?: string | null;
  rejectionReason?: string | null;
  /** Only stored for definitive business outcomes (see checkin.service). */
  idempotencyKey?: string | null;
  entryId?: string | null;
  attemptedAt?: Date;
}

export async function recordAttempt(dbOrTx: DbOrTx, a: AttemptInput) {
  const [row] = await dbOrTx
    .insert(checkinAttempts)
    .values({
      status: a.status,
      submittedOrderId: a.submittedOrderId?.slice(0, 255) ?? null,
      submittedScanId: a.submittedScanId?.slice(0, 255) ?? null,
      attendeeId: a.attendeeId ?? null,
      eventId: a.eventId ?? null,
      counterId: a.counterId ?? null,
      sessionId: a.sessionId ?? null,
      operatorNameSnapshot: a.operatorName ?? null,
      deviceIdSnapshot: a.deviceId ?? null,
      counterIdentifierSnapshot: a.counterIdentifier ?? null,
      eventStatusAtAttempt: a.eventStatus ?? null,
      rejectionReason: a.status === 'ACCEPTED' ? null : (a.rejectionReason ?? a.status),
      idempotencyKey: a.idempotencyKey ?? null,
      entryId: a.entryId ?? null,
      attemptedAt: a.attemptedAt ?? clock.now(),
    })
    .returning();
  return row;
}

/** Best-effort audit write used on failure paths: it must never mask the original error. */
export async function recordAttemptSafe(a: AttemptInput) {
  try {
    return await recordAttempt(db, a);
  } catch (err) {
    logger.error({ err, status: a.status }, 'Failed to write audit attempt');
    return null;
  }
}

export async function currentEventStatus(eventId?: string): Promise<{ id: string; status: string } | null> {
  const [e] = await db.select({ id: events.id, status: events.status }).from(events)
    .where(eventId ? eq(events.id, eventId) : undefined)
    .orderBy(sql`CASE WHEN ${events.status} = 'ACTIVE' THEN 0 ELSE 1 END`, desc(events.createdAt)).limit(1);
  return e ?? null;
}

export function submittedScanIdFrom(body: unknown): string | null {
  const v = (body as { scanId?: unknown } | undefined)?.scanId;
  return typeof v === 'string' ? v.trim().slice(0, 255) : null;
}

export { eq };
