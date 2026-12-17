import { and, asc, count, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { db, type Tx } from '../../config/database';
import {
  attendees, checkinAttempts, counterSessions, entries, events,
  type AttemptStatus,
} from '../../db/schema';
import { AppError } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { isUniqueViolation } from '../../utils/db-errors';
import { logger } from '../../utils/logger';
import { offsetOf, pageResult } from '../../utils/pagination';
import { formatInTimeZone } from '../../utils/time';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { currentEventStatus, recordAttempt, recordAttemptSafe } from '../audit/audit.service';
import { expireCounterSessions, lockCounter, refreshLiveStatus } from '../sessions/session.service';

type RejectionStatus = Exclude<AttemptStatus, 'ACCEPTED'>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVITY_TOUCH_MS = 30_000;

/** HTTP mapping + client message per rejection. error.code always equals the audit status. */
export const REJECTIONS: Record<RejectionStatus, { http: number; message: string }> = {
  INVALID_CODE: { http: 404, message: 'Invalid barcode' },
  EVENT_INACTIVE: { http: 403, message: 'Event is currently inactive' },
  COUNTER_DISABLED: { http: 403, message: 'This counter has been disabled by the administrator' },
  COUNTER_INACTIVE: { http: 401, message: 'Counter session is no longer active. Please log in again' },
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
  'ACCEPTED', 'INVALID_CODE', 'EVENT_INACTIVE',
]);

export interface CheckinOutcome { httpStatus: number; body: Record<string, unknown>; replayed: boolean }

export const rejectionBody = (status: RejectionStatus) => ({
  success: false, message: REJECTIONS[status].message, error: { code: status },
});

function successBody(
  a: { orderId: string; scanId: string; name: string; customValues: Record<string, unknown>; company: string | null; contactNo: string | null; registrationType: string | null; email: string | null; mealPreference: string | null },
  e: { id: string; eventId: string; counterIdentifier: string; operator: string; scannedAt: Date },
  tz: string, replayed: boolean,
) {
  return {
    success: true,
    message: replayed ? 'Check-in already processed (idempotent replay)' : 'Check-in successful',
    data: {
      attendee: { orderId: a.orderId, scanId: a.scanId, name: a.name, customValues: a.customValues, company: a.company, contactNo: a.contactNo, registrationType: a.registrationType, email: a.email, mealPreference: a.mealPreference },
      entry: { id: e.id, eventId: e.eventId, counterId: e.counterIdentifier, operator: e.operator, scannedAt: formatInTimeZone(e.scannedAt, tz) },
      replayed,
    },
  };
}

interface Input {
  counterUuid: string;
  sessionId?: string;
  tokenJti?: string;
  scanId: string;
  eventId?: string;
  idempotencyKey: string;
}

interface CheckinContextRow extends Record<string, unknown> {
  c_id: string;
  c_event_id: string;
  c_counter_id: string;
  c_assigned_operator: string;
  c_is_enabled: boolean;
  s_id: string;
  s_counter_id: string;
  s_event_id: string;
  s_token_jti: string;
  s_status: string;
  s_expires_at: Date | string;
  s_last_activity_at: Date | string;
  e_id: string;
  e_status: string;
  e_timezone: string;
  prev_status: string | null;
  prev_entry_id: string | null;
  pe_event_id: string | null;
  pe_order_id_snapshot: string | null;
  pe_attendee_name_snapshot: string | null;
  pe_counter_identifier_snapshot: string | null;
  pe_operator_name_snapshot: string | null;
  pe_scanned_at: Date | string | null;
  pa_scan_id: string | null;
  pa_custom_values: Record<string, unknown> | null;
  pa_company: string | null;
  pa_contact_no: string | null;
  pa_registration_type: string | null;
  pa_email: string | null;
  pa_meal_preference: string | null;
  pev_timezone: string | null;
  a_id: string | null;
  a_event_id: string | null;
  a_order_id: string | null;
  a_scan_id: string | null;
  a_name: string | null;
  a_custom_values: Record<string, unknown> | null;
  a_archived_at: Date | string | null;
  a_company: string | null;
  a_contact_no: string | null;
  a_registration_type: string | null;
  a_email: string | null;
  a_meal_preference: string | null;
}

type TxResult =
  | { kind: 'outcome'; outcome: CheckinOutcome; touchSessionId?: string; expireCounterId?: string }
  | { kind: 'unauthorized' };

const asDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));
const asJsonObject = (v: unknown): Record<string, unknown> => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  return {};
};

function replayOutcomeFromRejection(status: RejectionStatus): CheckinOutcome {
  const r = rejectionBody(status);
  return {
    httpStatus: REJECTIONS[status].http,
    body: { ...r, error: { ...r.error, replayed: true } },
    replayed: true,
  };
}

/** Returns the original result of a previously processed idempotency key in a single joined query. */
async function findReplay(input: Pick<Input, 'counterUuid' | 'idempotencyKey'>): Promise<CheckinOutcome | null> {
  const [row] = await db.select({
    status: checkinAttempts.status,
    entryId: checkinAttempts.entryId,
    eventId: entries.eventId,
    orderIdSnapshot: entries.orderIdSnapshot,
    attendeeNameSnapshot: entries.attendeeNameSnapshot,
    counterIdentifierSnapshot: entries.counterIdentifierSnapshot,
    operatorNameSnapshot: entries.operatorNameSnapshot,
    scannedAt: entries.scannedAt,
    scanId: attendees.scanId,
    customValues: attendees.customValues,
    company: attendees.company,
    contactNo: attendees.contactNo,
    registrationType: attendees.registrationType,
    email: attendees.email,
    mealPreference: attendees.mealPreference,
    tz: events.timezone,
  })
    .from(checkinAttempts)
    .leftJoin(entries, eq(entries.id, checkinAttempts.entryId))
    .leftJoin(attendees, eq(attendees.id, entries.attendeeId))
    .leftJoin(events, eq(events.id, entries.eventId))
    .where(and(eq(checkinAttempts.counterId, input.counterUuid), eq(checkinAttempts.idempotencyKey, input.idempotencyKey)))
    .limit(1);

  if (!row) return null;
  if (row.status !== 'ACCEPTED') {
    return replayOutcomeFromRejection(row.status as RejectionStatus);
  }
  return {
    httpStatus: 200,
    replayed: true,
    body: successBody(
      {
        orderId: row.orderIdSnapshot!,
        scanId: row.scanId!,
        name: row.attendeeNameSnapshot!,
        customValues: asJsonObject(row.customValues),
        company: row.company,
        contactNo: row.contactNo,
        registrationType: row.registrationType,
        email: row.email,
        mealPreference: row.mealPreference,
      },
      {
        id: row.entryId!,
        eventId: row.eventId!,
        counterIdentifier: row.counterIdentifierSnapshot!,
        operator: row.operatorNameSnapshot!,
        scannedAt: asDate(row.scannedAt!),
      },
      row.tz!,
      true,
    ),
  };
}

export async function processCheckin(input: Input): Promise<CheckinOutcome> {
  const now = clock.now();
  if (!input.sessionId || !UUID_RE.test(input.sessionId) || !UUID_RE.test(input.counterUuid) || !input.tokenJti) {
    await recordAttemptSafe({
      status: 'UNAUTHORIZED',
      submittedScanId: input.scanId,
      rejectionReason: REJECTIONS.UNAUTHORIZED.message,
      attemptedAt: now,
    });
    throw new AppError(401, 'UNAUTHORIZED', REJECTIONS.UNAUTHORIZED.message);
  }

  let txResult: TxResult;
  try {
    txResult = await db.transaction((tx) => runCheckin(tx, input, now));
  } catch (err) {
    // Concurrent duplicate of the same key lost the unique-index race: its transaction rolled back, return the winner's result.
    if (isUniqueViolation(err)) {
      const winner = await findReplay(input);
      if (winner) return winner;
    }
    logger.error({ err, scanId: input.scanId }, 'check-in transaction failed');
    // Nothing was committed, so no success is ever reported. Audit the failure best-effort.
    await recordAttemptSafe({
      status: 'SERVER_ERROR',
      submittedScanId: input.scanId,
      counterId: input.counterUuid,
      sessionId: input.sessionId,
      rejectionReason: 'Unhandled error during check-in transaction',
      attemptedAt: now,
    });
    throw new AppError(500, 'SERVER_ERROR', REJECTIONS.SERVER_ERROR.message);
  }

  if (txResult.kind === 'unauthorized') {
    const ev = await currentEventStatus().catch(() => null);
    await recordAttemptSafe({
      status: 'UNAUTHORIZED',
      submittedScanId: input.scanId,
      eventId: ev?.id,
      eventStatus: ev?.status,
      rejectionReason: REJECTIONS.UNAUTHORIZED.message,
      attemptedAt: now,
    });
    throw new AppError(401, 'UNAUTHORIZED', REJECTIONS.UNAUTHORIZED.message);
  }

  // Lazy expiry runs after commit in its own transaction (counter -> session lock order) to avoid FOR SHARE -> UPDATE deadlock.
  if (txResult.expireCounterId) {
    await db.transaction(async (tx) => {
      await lockCounter(tx, txResult.expireCounterId!);
      await expireCounterSessions(tx, txResult.expireCounterId!, now);
      await refreshLiveStatus(tx, txResult.expireCounterId!, now);
    }).catch((err) => logger.warn({ err, counterId: txResult.expireCounterId }, 'Failed to expire overdue counter session'));
  }

  // Touch last_activity_at outside the FOR SHARE transaction, and only when stale by >30s (0 extra RT on hot scans).
  if (txResult.touchSessionId) {
    const staleBefore = new Date(now.getTime() - ACTIVITY_TOUCH_MS);
    await db.update(counterSessions)
      .set({ lastActivityAt: now })
      .where(and(eq(counterSessions.id, txResult.touchSessionId), lt(counterSessions.lastActivityAt, staleBefore)))
      .catch((err) => logger.warn({ err, sessionId: txResult.touchSessionId }, 'Failed to update session last_activity_at'));
  }

  return txResult.outcome;
}

async function runCheckin(tx: Tx, input: Input, now: Date): Promise<TxResult> {
  const nowIso = now.toISOString();
  const manualEventId = input.eventId ?? null;

  // Single joined query acquiring shared row locks in canonical order: counter -> session -> event.
  // LEFT JOINs are intentionally excluded from FOR SHARE OF so nullable joins work and attendee rows remain unlocked.
  // The attendee join is gated on active counter/session/event/no-replay so inactive events never query attendees.
  const ctxRes = await tx.execute<CheckinContextRow>(sql`
    SELECT
      c.id AS c_id,
      c.event_id AS c_event_id,
      c.counter_id AS c_counter_id,
      c.assigned_operator AS c_assigned_operator,
      c.is_enabled AS c_is_enabled,
      s.id AS s_id,
      s.counter_id AS s_counter_id,
      s.event_id AS s_event_id,
      s.token_jti AS s_token_jti,
      s.status AS s_status,
      s.expires_at AS s_expires_at,
      s.last_activity_at AS s_last_activity_at,
      e.id AS e_id,
      e.status AS e_status,
      e.timezone AS e_timezone,
      prev.status AS prev_status,
      prev.entry_id AS prev_entry_id,
      pe.event_id AS pe_event_id,
      pe.order_id_snapshot AS pe_order_id_snapshot,
      pe.attendee_name_snapshot AS pe_attendee_name_snapshot,
      pe.counter_identifier_snapshot AS pe_counter_identifier_snapshot,
      pe.operator_name_snapshot AS pe_operator_name_snapshot,
      pe.scanned_at AS pe_scanned_at,
      pa.scan_id AS pa_scan_id,
      pa.custom_values AS pa_custom_values,
      pa.company AS pa_company,
      pa.contact_no AS pa_contact_no,
      pa.registration_type AS pa_registration_type,
      pa.email AS pa_email,
      pa.meal_preference AS pa_meal_preference,
      pev.timezone AS pev_timezone,
      a.id AS a_id,
      a.event_id AS a_event_id,
      a.order_id AS a_order_id,
      a.scan_id AS a_scan_id,
      a.name AS a_name,
      a.custom_values AS a_custom_values,
      a.archived_at AS a_archived_at,
      a.company AS a_company,
      a.contact_no AS a_contact_no,
      a.registration_type AS a_registration_type,
      a.email AS a_email,
      a.meal_preference AS a_meal_preference
    FROM counters c
    INNER JOIN counter_sessions s ON s.counter_id = c.id
    INNER JOIN events e ON e.id = c.event_id
    LEFT JOIN checkin_attempts prev
      ON prev.counter_id = c.id AND prev.idempotency_key = ${input.idempotencyKey}
    LEFT JOIN entries pe
      ON pe.id = prev.entry_id
    LEFT JOIN attendees pa
      ON pa.id = pe.attendee_id
    LEFT JOIN events pev
      ON pev.id = pe.event_id
    LEFT JOIN attendees a
      ON a.scan_id = ${input.scanId}
      AND prev.id IS NULL
      AND c.is_enabled = true
      AND s.token_jti = ${input.tokenJti}
      AND s.event_id = c.event_id
      AND s.status = 'ACTIVE'
      AND s.expires_at > ${nowIso}::timestamptz
      AND e.status = 'ACTIVE'
      AND (${manualEventId}::uuid IS NULL OR ${manualEventId}::uuid = s.event_id)
      AND char_length(${input.scanId}) = 10
    WHERE c.id = ${input.counterUuid}
      AND s.id = ${input.sessionId}
    LIMIT 1
    FOR SHARE OF c, s, e
  `);

  const row = ctxRes.rows[0];
  if (!row || row.s_token_jti !== input.tokenJti) {
    return { kind: 'unauthorized' };
  }

  const base = {
    submittedScanId: input.scanId,
    counterId: row.c_id,
    sessionId: row.s_id,
    operatorName: row.c_assigned_operator,
    counterIdentifier: row.c_counter_id,
    eventId: row.e_id,
    eventStatus: row.e_status,
    attemptedAt: now,
  };
  const reject = async (
    status: RejectionStatus,
    extra: { reason?: string; expireCounterId?: string } = {},
  ): Promise<TxResult> => {
    await recordAttempt(tx, {
      ...base,
      status,
      rejectionReason: extra.reason ?? REJECTIONS[status].message,
      idempotencyKey: KEYED_STATUSES.has(status) ? input.idempotencyKey : null,
    });
    return {
      kind: 'outcome',
      outcome: { httpStatus: REJECTIONS[status].http, body: rejectionBody(status), replayed: false },
      ...(extra.expireCounterId ? { expireCounterId: extra.expireCounterId } : {}),
    };
  };

  // Counter & session validation under shared lock (replaces redundant middleware query).
  if (!row.c_is_enabled) return reject('COUNTER_DISABLED');
  if (row.s_event_id !== row.c_event_id) {
    return reject('COUNTER_INACTIVE', { reason: 'Counter is assigned to a different event' });
  }
  const expiresAt = asDate(row.s_expires_at);
  if (row.s_status !== 'ACTIVE' || expiresAt <= now) {
    return reject('COUNTER_INACTIVE', {
      expireCounterId: row.s_status === 'ACTIVE' ? row.c_id : undefined,
    });
  }

  const lastActivityAt = asDate(row.s_last_activity_at);
  const touchSessionId = now.getTime() - lastActivityAt.getTime() > ACTIVITY_TOUCH_MS ? row.s_id : undefined;

  // Idempotent replay check happens after auth/session validation, matching original middleware precedence.
  if (row.prev_status !== null) {
    if (row.prev_status !== 'ACCEPTED') {
      return {
        kind: 'outcome',
        outcome: replayOutcomeFromRejection(row.prev_status as RejectionStatus),
        touchSessionId,
      };
    }
    return {
      kind: 'outcome',
      touchSessionId,
      outcome: {
        httpStatus: 200,
        replayed: true,
        body: successBody(
          {
            orderId: row.pe_order_id_snapshot!,
            scanId: row.pa_scan_id!,
            name: row.pe_attendee_name_snapshot!,
            customValues: asJsonObject(row.pa_custom_values),
            company: row.pa_company,
            contactNo: row.pa_contact_no,
            registrationType: row.pa_registration_type,
            email: row.pa_email,
            mealPreference: row.pa_meal_preference,
          },
          {
            id: row.prev_entry_id!,
            eventId: row.pe_event_id!,
            counterIdentifier: row.pe_counter_identifier_snapshot!,
            operator: row.pe_operator_name_snapshot!,
            scannedAt: asDate(row.pe_scanned_at!),
          },
          row.pev_timezone!,
          true,
        ),
      },
    };
  }

  // The counter's event was locked FOR SHARE; inactive => reject WITHOUT any attendee match.
  if (row.e_status !== 'ACTIVE') return reject('EVENT_INACTIVE');

  if (manualEventId && manualEventId !== row.s_event_id) return reject('INVALID_CODE');
  if (input.scanId.length !== 10) return reject('INVALID_CODE');

  if (!row.a_id || row.a_archived_at !== null || row.a_event_id !== row.s_event_id) {
    return reject('INVALID_CODE');
  }

  const submittedOrderId = row.a_order_id!.slice(0, 255);
  const submittedScanId = input.scanId.slice(0, 255);

  // Atomic writable CTE: inserts entry and linked ACCEPTED audit row in a single DB round-trip.
  const insertRes = await tx.execute<{ id: string; scanned_at: Date | string }>(sql`
    WITH new_entry AS (
      INSERT INTO entries (
        attendee_id, counter_id, event_id, session_id,
        order_id_snapshot, attendee_name_snapshot,
        operator_name_snapshot, counter_identifier_snapshot,
        idempotency_key, scanned_at
      ) VALUES (
        ${row.a_id}, ${row.c_id}, ${row.e_id}, ${row.s_id},
        ${row.a_order_id}, ${row.a_name},
        ${row.c_assigned_operator}, ${row.c_counter_id},
        ${input.idempotencyKey}, ${nowIso}::timestamptz
      )
      RETURNING id, scanned_at
    ),
    new_attempt AS (
      INSERT INTO checkin_attempts (
        status, submitted_order_id, submitted_scan_id, attendee_id,
        event_id, counter_id, session_id,
        operator_name_snapshot, counter_identifier_snapshot,
        event_status_at_attempt, rejection_reason,
        idempotency_key, entry_id, attempted_at
      )
      SELECT
        'ACCEPTED', ${submittedOrderId}, ${submittedScanId}, ${row.a_id},
        ${row.e_id}, ${row.c_id}, ${row.s_id},
        ${row.c_assigned_operator}, ${row.c_counter_id},
        ${row.e_status}, NULL,
        ${input.idempotencyKey}, new_entry.id, new_entry.scanned_at
      FROM new_entry
      RETURNING id
    )
    SELECT id, scanned_at FROM new_entry
  `);

  const inserted = insertRes.rows[0];
  return {
    kind: 'outcome',
    touchSessionId,
    outcome: {
      httpStatus: 201,
      replayed: false,
      body: successBody(
        {
          orderId: row.a_order_id!,
          scanId: row.a_scan_id!,
          name: row.a_name!,
          customValues: asJsonObject(row.a_custom_values),
          company: row.a_company,
          contactNo: row.a_contact_no,
          registrationType: row.a_registration_type,
          email: row.a_email,
          mealPreference: row.a_meal_preference,
        },
        {
          id: inserted.id,
          eventId: row.e_id,
          counterIdentifier: row.c_counter_id,
          operator: row.c_assigned_operator,
          scannedAt: asDate(inserted.scanned_at),
        },
        row.e_timezone,
        false,
      ),
    },
  };
}

export async function checkinHistory(counterUuid: string, q: { page: number; pageSize: number; sortOrder: 'asc' | 'desc' }) {
  const where = eq(checkinAttempts.counterId, counterUuid);
  const [rows, [{ total }]] = await Promise.all([
    db.select({ attempt: checkinAttempts, entry: entries, timezone: events.timezone }).from(checkinAttempts)
      .leftJoin(entries, eq(entries.id, checkinAttempts.entryId))
      .leftJoin(events, eq(events.id, checkinAttempts.eventId))
      .where(where).orderBy(q.sortOrder === 'asc' ? asc(checkinAttempts.attemptedAt) : desc(checkinAttempts.attemptedAt))
      .limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(checkinAttempts).where(where),
  ]);
  return pageResult(rows.map(({ attempt, entry, timezone }) => ({
    ...attemptDto(attempt, timezone ?? 'Asia/Kolkata'),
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
      eventId: a.eventId,
      orderId: a.orderId,
      scanId: a.scanId,
      name: a.name,
      customValues: a.customValues,
      company: a.company,
      contactNo: a.contactNo,
      registrationType: a.registrationType,
      email: a.email,
      mealPreference: a.mealPreference,
    },
    entry: entryDto(e, timezone),
  };
}

export async function listAttendeeOrderIds(eventId: string) {
  return db.transaction(async (tx) => {
    const [event] = await tx.select({ id: events.id, status: events.status })
      .from(events).where(eq(events.id, eventId)).limit(1).for('share');
    if (!event || event.status !== 'ACTIVE') {
      throw new AppError(403, 'EVENT_INACTIVE', REJECTIONS.EVENT_INACTIVE.message);
    }
    return tx.select({ orderId: attendees.orderId, scanId: attendees.scanId, name: attendees.name })
      .from(attendees).where(and(eq(attendees.eventId, event.id), isNull(attendees.archivedAt)))
      .orderBy(asc(attendees.orderId));
  });
}
