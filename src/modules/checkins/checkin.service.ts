import { and, asc, count, desc, eq } from 'drizzle-orm';
import { db, type Tx } from '../../config/database';
import {
  attendees, checkinAttempts, counterSessions, counters, entries, events,
  type AttemptStatus, type EventDay,
} from '../../db/schema';
import { AppError } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { isUniqueViolation } from '../../utils/db-errors';
import { logger } from '../../utils/logger';
import { offsetOf, pageResult } from '../../utils/pagination';
import { formatInTimeZone, localDateString } from '../../utils/time';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { recordAttempt, recordAttemptSafe } from '../audit/audit.service';
import { getEvent } from '../events/event.service';

type RejectionStatus = Exclude<AttemptStatus, 'ACCEPTED'>;

/** HTTP mapping + client message per rejection. error.code always equals the audit status. */
export const REJECTIONS: Record<RejectionStatus, { http: number; message: string }> = {
  INVALID_CODE: { http: 404, message: 'Invalid barcode' },
  EVENT_INACTIVE: { http: 403, message: 'Event is currently inactive' },
  EVENT_NOT_ACTIVE_DATE: { http: 403, message: 'Check-in is not available today (outside the event dates)' },
  COUNTER_DISABLED: { http: 403, message: 'This counter has been disabled by the administrator' },
  COUNTER_INACTIVE: { http: 401, message: 'Counter session is no longer active. Please log in again' },
  COUNTER_NOT_ASSIGNED_TO_EVENT_DAY: { http: 403, message: 'This counter is not assigned to today\'s event day' },
  NOT_PERMITTED: { http: 403, message: 'This scan has been marked as not permitted by the administrator' },
  UNAUTHORIZED: { http: 401, message: 'Authentication required' },
  SERVER_ERROR: { http: 500, message: 'Check-in could not be processed' },
};

/**
 * Statuses that are tied to the scan's own logical outcome. Only these remember the idempotency key,
 * so a later retry returns the ORIGINAL result. Transient failures (auth, server error)
 * never consume the key, so the same queued scan can be retried after re-login or a hiccup.
 */
const KEYED_STATUSES = new Set<AttemptStatus>([
  'ACCEPTED', 'INVALID_CODE', 'EVENT_INACTIVE', 'EVENT_NOT_ACTIVE_DATE', 'COUNTER_NOT_ASSIGNED_TO_EVENT_DAY',
]);

export interface CheckinOutcome { httpStatus: number; body: Record<string, unknown>; replayed: boolean }

export const rejectionBody = (status: RejectionStatus) => ({
  success: false, message: REJECTIONS[status].message, error: { code: status },
});

function successBody(
  a: { orderId: string; name: string; company: string | null; contactNo: string | null; registrationType: string | null; email: string | null; mealPreference: string | null },
  e: { id: string; eventDay: EventDay; counterIdentifier: string; deviceId: string; operator: string; scannedAt: Date },
  tz: string, replayed: boolean,
) {
  return {
    success: true,
    message: replayed ? 'Check-in already processed (idempotent replay)' : 'Check-in successful',
    data: {
      attendee: { orderId: a.orderId, name: a.name, company: a.company, contactNo: a.contactNo, registrationType: a.registrationType, email: a.email, mealPreference: a.mealPreference },
      entry: { id: e.id, eventDay: e.eventDay, counterId: e.counterIdentifier, deviceId: e.deviceId, operator: e.operator, scannedAt: formatInTimeZone(e.scannedAt, tz) },
      replayed,
    },
  };
}

interface Input { counterUuid: string; sessionId: string; orderId: string; idempotencyKey: string }

/** Returns the original result of a previously processed idempotency key, if any. */
async function findReplay(input: Pick<Input, 'counterUuid' | 'idempotencyKey'>): Promise<CheckinOutcome | null> {
  const [attempt] = await db.select().from(checkinAttempts)
    .where(and(eq(checkinAttempts.counterId, input.counterUuid), eq(checkinAttempts.idempotencyKey, input.idempotencyKey))).limit(1);
  if (!attempt) return null;
  if (attempt.status !== 'ACCEPTED') {
    const r = rejectionBody(attempt.status as RejectionStatus);
    return { httpStatus: REJECTIONS[attempt.status as RejectionStatus].http, body: { ...r, error: { ...r.error, replayed: true } }, replayed: true };
  }
  const [row] = await db.select({ entry: entries, attendee: attendees, tz: events.timezone })
    .from(entries).innerJoin(attendees, eq(attendees.id, entries.attendeeId)).innerJoin(events, eq(events.id, entries.eventId))
    .where(eq(entries.id, attempt.entryId!)).limit(1);
  const { entry: e, attendee: a, tz } = row;
  return {
    httpStatus: 200, replayed: true,
    body: successBody(
      { orderId: e.orderIdSnapshot, name: e.attendeeNameSnapshot, company: a.company, contactNo: a.contactNo, registrationType: a.registrationType, email: a.email, mealPreference: a.mealPreference },
      { id: e.id, eventDay: e.eventDay, counterIdentifier: e.counterIdentifierSnapshot, deviceId: e.deviceIdSnapshot, operator: e.operatorNameSnapshot, scannedAt: e.scannedAt },
      tz, true),
  };
}

export async function processCheckin(input: Input): Promise<CheckinOutcome> {
  const replay = await findReplay(input);
  if (replay) return replay;
  try {
    return await db.transaction((tx) => runCheckin(tx, input));
  } catch (err) {
    // Concurrent duplicate of the same key lost the unique-index race: its transaction rolled back, return the winner's result.
    if (isUniqueViolation(err)) {
      const winner = await findReplay(input);
      if (winner) return winner;
    }
    logger.error({ err, orderId: input.orderId }, 'check-in transaction failed');
    // Nothing was committed, so no success is ever reported. Audit the failure best-effort.
    await recordAttemptSafe({ status: 'SERVER_ERROR', submittedOrderId: input.orderId, counterId: input.counterUuid,
      sessionId: input.sessionId, rejectionReason: 'Unhandled error during check-in transaction' });
    throw new AppError(500, 'SERVER_ERROR', REJECTIONS.SERVER_ERROR.message);
  }
}

async function runCheckin(tx: Tx, input: Input): Promise<CheckinOutcome> {
  const now = clock.now();

  // Shared row locks: concurrent scans proceed in parallel, but an admin UPDATE of the counter,
  // session or event must wait for us (and later scans see the committed result).
  const [counter] = await tx.select().from(counters).where(eq(counters.id, input.counterUuid)).for('share');
  const [session] = await tx.select().from(counterSessions).where(eq(counterSessions.id, input.sessionId)).for('share');
  const [event] = await tx.select().from(events).orderBy(asc(events.createdAt)).limit(1).for('share');

  const base = {
    submittedOrderId: input.orderId, counterId: counter.id, sessionId: session?.id ?? null,
    operatorName: counter.assignedOperator, deviceId: counter.deviceId, counterIdentifier: counter.counterId,
    eventId: event?.id ?? null, eventStatus: event?.status ?? null, attemptedAt: now,
  };
  const reject = async (status: RejectionStatus, extra: { eventDay?: EventDay | null; reason?: string } = {}): Promise<CheckinOutcome> => {
    await recordAttempt(tx, {
      ...base, status, eventDay: extra.eventDay ?? null, rejectionReason: extra.reason ?? REJECTIONS[status].message,
      idempotencyKey: KEYED_STATUSES.has(status) ? input.idempotencyKey : null,
    });
    return { httpStatus: REJECTIONS[status].http, body: rejectionBody(status), replayed: false };
  };

  // 2-3. Counter still enabled and session still valid (re-verified under lock, after the middleware check).
  if (!counter.isEnabled) return reject('COUNTER_DISABLED');
  if (!session || session.counterId !== counter.id || session.status !== 'ACTIVE' || session.expiresAt <= now) return reject('COUNTER_INACTIVE');

  // 4-7. Event configuration read under lock; inactive => reject WITHOUT any attendee lookup.
  if (!event || event.status !== 'ACTIVE') return reject('EVENT_INACTIVE');

  // 8-10. Today's date in the event timezone must be Day 1 or Day 2.
  const today = localDateString(now, event.timezone);
  const eventDay: EventDay | null = today === event.day1Date ? 'DAY_1' : today === event.day2Date ? 'DAY_2' : null;
  if (!eventDay) return reject('EVENT_NOT_ACTIVE_DATE');

  // 11. Counter must be assigned to this day.
  if (!counter.assignedEventDays.includes(eventDay)) return reject('COUNTER_NOT_ASSIGNED_TO_EVENT_DAY', { eventDay });

  // 12-13. Only now is the attendee looked up.
  const [attendee] = await tx.select().from(attendees).where(eq(attendees.orderId, input.orderId)).limit(1);
  if (!attendee) return reject('INVALID_CODE', { eventDay });

  // 14-15. Entry + audit record, committed together with the transaction.
  const [entry] = await tx.insert(entries).values({
    attendeeId: attendee.id, counterId: counter.id, eventId: event.id, sessionId: session.id, eventDay,
    orderIdSnapshot: attendee.orderId, attendeeNameSnapshot: attendee.name,
    operatorNameSnapshot: counter.assignedOperator, deviceIdSnapshot: counter.deviceId, counterIdentifierSnapshot: counter.counterId,
    idempotencyKey: input.idempotencyKey, scannedAt: now,
  }).returning();
  await recordAttempt(tx, { ...base, status: 'ACCEPTED', attendeeId: attendee.id, eventDay, idempotencyKey: input.idempotencyKey, entryId: entry.id });

  return {
    httpStatus: 201, replayed: false,
    body: successBody(
      { orderId: attendee.orderId, name: attendee.name, company: attendee.company, contactNo: attendee.contactNo, registrationType: attendee.registrationType, email: attendee.email, mealPreference: attendee.mealPreference },
      { id: entry.id, eventDay, counterIdentifier: counter.counterId, deviceId: counter.deviceId, operator: counter.assignedOperator, scannedAt: now },
      event.timezone, false),
  };
}

export async function checkinHistory(counterUuid: string, q: { page: number; pageSize: number; eventDay?: EventDay; sortOrder: 'asc' | 'desc' }) {
  const tz = (await getEvent()).timezone;
  const where = and(eq(checkinAttempts.counterId, counterUuid), q.eventDay ? eq(checkinAttempts.eventDay, q.eventDay) : undefined);
  const [rows, [{ total }]] = await Promise.all([
    db.select({ attempt: checkinAttempts, entry: entries }).from(checkinAttempts)
      .leftJoin(entries, eq(entries.id, checkinAttempts.entryId))
      .where(where).orderBy(q.sortOrder === 'asc' ? asc(checkinAttempts.attemptedAt) : desc(checkinAttempts.attemptedAt))
      .limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(checkinAttempts).where(where),
  ]);
  return pageResult(rows.map(({ attempt, entry }) => ({
    ...attemptDto(attempt, tz),
    result: attempt.status === 'ACCEPTED' ? 'ACCEPTED' : 'REJECTED',
    orderId: attempt.submittedOrderId,
    attendeeName: entry?.attendeeNameSnapshot ?? null,
  })), total, q.page, q.pageSize);
}

export async function lastAcceptedEntry(counterUuid: string) {
  const [row] = await db.select({ entry: entries, attendee: attendees, timezone: events.timezone })
    .from(entries)
    .innerJoin(attendees, eq(attendees.id, entries.attendeeId))
    .innerJoin(events, eq(events.id, entries.eventId))
    .where(eq(entries.counterId, counterUuid))
    .orderBy(desc(entries.scannedAt))
    .limit(1);

  if (!row) return { attendee: null, entry: null };
  const { entry: e, attendee: a, timezone } = row;
  return {
    attendee: {
      orderId: a.orderId,
      name: a.name,
      company: a.company,
      contactNo: a.contactNo,
      registrationType: a.registrationType,
      email: a.email,
      mealPreference: a.mealPreference,
    },
    entry: entryDto(e, timezone),
  };
}

export async function listAttendeeOrderIds() {
  return db.select({ orderId: attendees.orderId, name: attendees.name })
    .from(attendees)
    .orderBy(asc(attendees.orderId));
}
