import { and, asc, count, desc, eq, gte, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../config/database';
import { attendees, checkinAttempts, counters, entries, type AttemptStatus } from '../../db/schema';
import { conflict, notFound, unprocessable } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { offsetOf, pageResult } from '../../utils/pagination';
import { formatInTimeZone, parseRangeBoundary } from '../../utils/time';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { getEvent, getEventById, toEventDto } from '../events/event.service';
import type { AttemptsQuery, ConsolidatedQuery, EntriesQuery, Filters, GroupQuery } from './report.schemas';
import type { Column } from './export';

export const EXPORT_ROW_LIMIT = 50_000;

async function range(q: { eventId?: string; from?: string; to?: string }) {
  const ev = q.eventId ? await getEventById(q.eventId) : await getEvent();
  const from = q.from ? parseRangeBoundary(q.from, ev.timezone, false) : undefined;
  const to = q.to ? parseRangeBoundary(q.to, ev.timezone, true) : undefined;
  if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) throw unprocessable('Invalid date range', 'INVALID_DATE_RANGE');
  if (from && to && from > to) throw unprocessable('"from" must not be after "to"', 'INVALID_DATE_RANGE');
  return { tz: ev.timezone, from, to };
}

const entryConds = (q: Filters, r: { from?: Date; to?: Date }): SQL[] => [
  ...(q.eventId ? [eq(entries.eventId, q.eventId)] : []),
  ...(q.counterId ? [eq(entries.counterIdentifierSnapshot, q.counterId)] : []),
  ...(q.operator ? [eq(entries.operatorNameSnapshot, q.operator)] : []),
  ...(q.orderId ? [eq(entries.orderIdSnapshot, q.orderId)] : []),
  ...(r.from ? [gte(entries.scannedAt, r.from)] : []),
  ...(r.to ? [lte(entries.scannedAt, r.to)] : []),
];
const attemptConds = (q: Filters, r: { from?: Date; to?: Date }): SQL[] => [
  ...(q.eventId ? [eq(checkinAttempts.eventId, q.eventId)] : []),
  ...(q.counterId ? [eq(checkinAttempts.counterIdentifierSnapshot, q.counterId)] : []),
  ...(q.operator ? [eq(checkinAttempts.operatorNameSnapshot, q.operator)] : []),
  ...(q.orderId ? [or(eq(checkinAttempts.submittedOrderId, q.orderId), and(isNull(checkinAttempts.submittedOrderId), eq(checkinAttempts.submittedScanId, q.orderId)))!] : []),
  ...(r.from ? [gte(checkinAttempts.attemptedAt, r.from)] : []),
  ...(r.to ? [lte(checkinAttempts.attemptedAt, r.to)] : []),
];

// ---------------------------------------------------------------- summary / dashboard
interface SummaryCounterWiseRow extends Record<string, unknown> {
  id: string;
  counter_id: string;
  operator: string;
  is_enabled: boolean;
  live_status: 'ACTIVE' | 'INACTIVE';
  entries: number;
  unique_attendees: number;
  rejected_attempts: number;
  last_entry_at: string | null;
}

interface SummaryRecentEntryRow {
  id: string;
  attendee_id: string;
  event_id: string;
  order_id_snapshot: string;
  attendee_name_snapshot: string;
  counter_identifier_snapshot: string;
  operator_name_snapshot: string;
  scanned_at: string;
}

interface SummaryRecentInvalidRow {
  id: string;
  status: AttemptStatus;
  rejection_reason: string | null;
  submitted_order_id: string | null;
  submitted_scan_id: string | null;
  attendee_id: string | null;
  event_id: string | null;
  event_status_at_attempt: string | null;
  counter_identifier_snapshot: string | null;
  operator_name_snapshot: string | null;
  entry_id: string | null;
  attempted_at: string;
}

interface SummaryAggregateRow extends Record<string, unknown> {
  total_registered: number;
  entries_total: number;
  entries_unique: number;
  attempts_total: number;
  attempts_accepted: number;
  attempts_rejected: number;
  attempts_by_status: Record<string, number> | null;
  counters_total: number;
  counters_active: number;
  counters_inactive: number;
  counters_enabled: number;
  counters_disabled: number;
  counter_wise: SummaryCounterWiseRow[] | null;
  recent_entries: SummaryRecentEntryRow[] | null;
  recent_invalid: SummaryRecentInvalidRow[] | null;
}

/**
 * Computes the admin dashboard summary in a single read-only SQL statement (1 pool connection,
 * zero write sweeps). Counter liveStatus is evaluated directly against non-expired ACTIVE rows
 * in `counter_sessions` so expiry is reflected immediately without running UPDATE locks on GET.
 */
export async function summary(filter: { eventId?: string } = {}) {
  const event = filter.eventId ? await getEventById(filter.eventId) : await getEvent();
  const eventIdParam = filter.eventId ?? null;
  const nowIso = clock.now().toISOString();

  const res = await db.execute<SummaryAggregateRow>(sql`
    WITH
      reg AS (
        SELECT count(*)::int AS n
        FROM attendees a
        WHERE a.archived_at IS NULL
          AND (${eventIdParam}::uuid IS NULL OR a.event_id = ${eventIdParam}::uuid)
      ),
      ent AS (
        SELECT count(*)::int AS total,
               count(distinct e.attendee_id)::int AS unique_attendees
        FROM entries e
        WHERE (${eventIdParam}::uuid IS NULL OR e.event_id = ${eventIdParam}::uuid)
      ),
      att AS (
        SELECT count(*)::int AS total,
               count(*) filter (where ca.status = 'ACCEPTED')::int AS accepted,
               count(*) filter (where ca.status <> 'ACCEPTED')::int AS rejected
        FROM checkin_attempts ca
        WHERE (${eventIdParam}::uuid IS NULL OR ca.event_id = ${eventIdParam}::uuid)
      ),
      by_status AS (
        SELECT coalesce(json_object_agg(status, n), '{}'::json) AS obj
        FROM (
          SELECT ca.status, count(*)::int AS n
          FROM checkin_attempts ca
          WHERE (${eventIdParam}::uuid IS NULL OR ca.event_id = ${eventIdParam}::uuid)
          GROUP BY ca.status
        ) s
      ),
      counter_live AS (
        SELECT c.id,
               c.counter_id,
               c.assigned_operator,
               c.is_enabled,
               CASE WHEN EXISTS (
                 SELECT 1 FROM counter_sessions cs
                 WHERE cs.counter_id = c.id
                   AND cs.status = 'ACTIVE'
                   AND cs.expires_at > ${nowIso}::timestamptz
               ) THEN 'ACTIVE' ELSE 'INACTIVE' END AS live_status
        FROM counters c
        WHERE (${eventIdParam}::uuid IS NULL OR c.event_id = ${eventIdParam}::uuid)
      ),
      cnt AS (
        SELECT count(*)::int AS total,
               count(*) filter (where live_status = 'ACTIVE')::int AS active,
               count(*) filter (where live_status = 'INACTIVE')::int AS inactive,
               count(*) filter (where is_enabled)::int AS enabled,
               count(*) filter (where not is_enabled)::int AS disabled
        FROM counter_live
      ),
      counter_entries AS (
        SELECT e.counter_id,
               count(*)::int AS entries,
               count(distinct e.attendee_id)::int AS unique_attendees,
               max(e.scanned_at) AS last_entry_at
        FROM entries e
        WHERE (${eventIdParam}::uuid IS NULL OR e.event_id = ${eventIdParam}::uuid)
        GROUP BY e.counter_id
      ),
      counter_rejected AS (
        SELECT ca.counter_id,
               count(*)::int AS rejected_attempts
        FROM checkin_attempts ca
        WHERE ca.status <> 'ACCEPTED'
          AND (${eventIdParam}::uuid IS NULL OR ca.event_id = ${eventIdParam}::uuid)
        GROUP BY ca.counter_id
      ),
      counter_wise AS (
        SELECT coalesce(json_agg(row_to_json(cw) ORDER BY cw.counter_id ASC), '[]'::json) AS items
        FROM (
          SELECT cl.id,
                 cl.counter_id,
                 cl.assigned_operator AS operator,
                 cl.is_enabled,
                 cl.live_status,
                 coalesce(ce.entries, 0)::int AS entries,
                 coalesce(ce.unique_attendees, 0)::int AS unique_attendees,
                 coalesce(cr.rejected_attempts, 0)::int AS rejected_attempts,
                 ce.last_entry_at
          FROM counter_live cl
          LEFT JOIN counter_entries ce ON ce.counter_id = cl.id
          LEFT JOIN counter_rejected cr ON cr.counter_id = cl.id
        ) cw
      ),
      recent_entries AS (
        SELECT coalesce(json_agg(row_to_json(re) ORDER BY re.scanned_at DESC), '[]'::json) AS items
        FROM (
          SELECT e.id, e.attendee_id, e.event_id, e.order_id_snapshot,
                 e.attendee_name_snapshot, e.counter_identifier_snapshot,
                 e.operator_name_snapshot, e.scanned_at
          FROM entries e
          WHERE (${eventIdParam}::uuid IS NULL OR e.event_id = ${eventIdParam}::uuid)
          ORDER BY e.scanned_at DESC
          LIMIT 20
        ) re
      ),
      recent_invalid AS (
        SELECT coalesce(json_agg(row_to_json(ri) ORDER BY ri.attempted_at DESC), '[]'::json) AS items
        FROM (
          SELECT ca.id, ca.status, ca.rejection_reason, ca.submitted_order_id,
                 ca.submitted_scan_id, ca.attendee_id, ca.event_id,
                 ca.event_status_at_attempt, ca.counter_identifier_snapshot,
                 ca.operator_name_snapshot, ca.entry_id, ca.attempted_at
          FROM checkin_attempts ca
          WHERE ca.status = 'INVALID_CODE'
            AND (${eventIdParam}::uuid IS NULL OR ca.event_id = ${eventIdParam}::uuid)
          ORDER BY ca.attempted_at DESC
          LIMIT 20
        ) ri
      )
    SELECT
      reg.n AS total_registered,
      ent.total AS entries_total,
      ent.unique_attendees AS entries_unique,
      att.total AS attempts_total,
      att.accepted AS attempts_accepted,
      att.rejected AS attempts_rejected,
      by_status.obj AS attempts_by_status,
      cnt.total AS counters_total,
      cnt.active AS counters_active,
      cnt.inactive AS counters_inactive,
      cnt.enabled AS counters_enabled,
      cnt.disabled AS counters_disabled,
      counter_wise.items AS counter_wise,
      recent_entries.items AS recent_entries,
      recent_invalid.items AS recent_invalid
    FROM reg, ent, att, by_status, cnt, counter_wise, recent_entries, recent_invalid
  `);

  const row = res.rows[0];
  const counterWise = (row.counter_wise ?? []).map((x) => ({
    id: x.id,
    counterId: x.counter_id,
    operator: x.operator,
    isEnabled: x.is_enabled,
    liveStatus: x.live_status,
    entries: x.entries,
    uniqueAttendees: x.unique_attendees,
    rejectedAttempts: x.rejected_attempts,
    lastEntryAt: x.last_entry_at ? formatInTimeZone(new Date(x.last_entry_at), event.timezone) : null,
  }));
  const recentActivity = (row.recent_entries ?? []).map((e) => ({
    id: e.id,
    attendeeId: e.attendee_id,
    eventId: e.event_id,
    orderId: e.order_id_snapshot,
    attendeeName: e.attendee_name_snapshot,
    counterId: e.counter_identifier_snapshot,
    operator: e.operator_name_snapshot,
    scannedAt: formatInTimeZone(new Date(e.scanned_at), event.timezone),
  }));
  const recentInvalidAttempts = (row.recent_invalid ?? []).map((a) => ({
    id: a.id,
    status: a.status,
    accepted: a.status === 'ACCEPTED',
    rejectionReason: a.rejection_reason,
    submittedOrderId: a.submitted_order_id,
    submittedScanId: a.submitted_scan_id,
    attendeeId: a.attendee_id,
    eventId: a.event_id,
    eventStatusAtAttempt: a.event_status_at_attempt,
    counterId: a.counter_identifier_snapshot,
    operator: a.operator_name_snapshot,
    entryId: a.entry_id,
    attemptedAt: formatInTimeZone(new Date(a.attempted_at), event.timezone),
  }));

  return {
    event: toEventDto(event),
    filter: { eventId: filter.eventId ?? null },
    attendees: { totalRegistered: row.total_registered },
    entries: { total: row.entries_total, uniqueAttendees: row.entries_unique },
    attempts: {
      total: row.attempts_total,
      accepted: row.attempts_accepted,
      rejected: row.attempts_rejected,
      byStatus: row.attempts_by_status ?? {},
    },
    counters: {
      total: row.counters_total,
      active: row.counters_active,
      inactive: row.counters_inactive,
      enabled: row.counters_enabled,
      disabled: row.counters_disabled,
    },
    counterWise,
    recentActivity,
    recentInvalidAttempts,
  };
}

// ---------------------------------------------------------------- entries report
const ENTRY_COLUMNS: Column[] = [
  { header: 'Order ID', key: 'orderId' }, { header: 'Scan ID', key: 'scanId', width: 14 },
  { header: 'Attendee Name', key: 'attendeeName', width: 26 },
  { header: 'Company', key: 'company', width: 24 }, { header: 'Registration Type', key: 'registrationType' }, { header: 'Meal Preference', key: 'mealPreference' },
  { header: 'Result', key: 'result' },
  { header: 'Contact No.', key: 'contactNo' }, { header: 'Email Id', key: 'email', width: 28 },
  { header: 'Event ID', key: 'eventId' }, { header: 'Counter ID', key: 'counterId' },
  { header: 'Operator', key: 'operator', width: 22 }, { header: 'Scanned At', key: 'scannedAt', width: 26 },
  { header: 'Entry Transaction ID', key: 'entryId', width: 38 },
];
export const entryColumns = ENTRY_COLUMNS;

export async function entriesReport(q: EntriesQuery, all: boolean) {
  const r = await range(q);
  const where = and(...entryConds(q, r));
  const sortCol = { scannedAt: entries.scannedAt, orderId: entries.orderIdSnapshot, name: entries.attendeeNameSnapshot,
    counterId: entries.counterIdentifierSnapshot, operator: entries.operatorNameSnapshot }[q.sortBy];
  const order = q.sortOrder === 'asc' ? asc(sortCol) : desc(sortCol);
  let query = db.select({ e: entries, a: attendees, t: checkinAttempts }).from(entries).innerJoin(attendees, eq(attendees.id, entries.attendeeId))
    .leftJoin(checkinAttempts, eq(checkinAttempts.entryId, entries.id))
    .where(where).orderBy(order, desc(entries.id)).$dynamic();
  query = all ? query.limit(EXPORT_ROW_LIMIT) : query.limit(q.pageSize).offset(offsetOf(q.page, q.pageSize));
  const [rows, [{ total }]] = await Promise.all([query, db.select({ total: count() }).from(entries).where(where)]);
  const items = rows.map(({ e, a, t }) => ({
    entryId: e.id, orderId: e.orderIdSnapshot, scanId: a.scanId, attendeeName: e.attendeeNameSnapshot, company: a.company,
    registrationType: a.registrationType, mealPreference: a.mealPreference,
    result: t?.status === 'ACCEPTED' ? 'ACCEPTED' : 'REJECTED',
    contactNo: a.contactNo, email: a.email, eventId: e.eventId,
    counterId: e.counterIdentifierSnapshot, operator: e.operatorNameSnapshot,
    scannedAt: formatInTimeZone(e.scannedAt, r.tz),
  }));
  return { items, total };
}

// ---------------------------------------------------------------- attempts report
export const attemptColumns: Column[] = [
  { header: 'Attempt ID', key: 'attemptId', width: 38 }, { header: 'Attempted At', key: 'attemptedAt', width: 26 },
  { header: 'Submitted Order ID', key: 'submittedOrderId', width: 22 },
  { header: 'Submitted Scan ID', key: 'submittedScanId', width: 16 }, { header: 'Result', key: 'result' },
  { header: 'Status', key: 'status', width: 32 }, { header: 'Rejection Reason', key: 'rejectionReason', width: 40 },
  { header: 'Event Status At Attempt', key: 'eventStatusAtAttempt' }, { header: 'Event ID', key: 'eventId' },
  { header: 'Counter ID', key: 'counterId' }, { header: 'Operator', key: 'operator', width: 22 },
  { header: 'Attendee Name', key: 'attendeeName', width: 26 }, { header: 'Entry Transaction ID', key: 'entryId', width: 38 },
];

export async function attemptsReport(q: AttemptsQuery, all: boolean) {
  const r = await range(q);
  const conds = attemptConds(q, r);
  if (q.result === 'ACCEPTED') conds.push(eq(checkinAttempts.status, 'ACCEPTED'));
  if (q.result === 'REJECTED') conds.push(ne(checkinAttempts.status, 'ACCEPTED'));
  if (q.status) conds.push(eq(checkinAttempts.status, q.status));
  const where = and(...conds);
  const sortCol = { attemptedAt: checkinAttempts.attemptedAt, status: checkinAttempts.status,
    orderId: checkinAttempts.submittedOrderId, counterId: checkinAttempts.counterIdentifierSnapshot }[q.sortBy];
  let query = db.select({ t: checkinAttempts, name: attendees.name }).from(checkinAttempts)
    .leftJoin(attendees, eq(attendees.id, checkinAttempts.attendeeId))
    .where(where).orderBy(q.sortOrder === 'asc' ? asc(sortCol) : desc(sortCol), desc(checkinAttempts.id)).$dynamic();
  query = all ? query.limit(EXPORT_ROW_LIMIT) : query.limit(q.pageSize).offset(offsetOf(q.page, q.pageSize));
  const [rows, [{ total }]] = await Promise.all([query, db.select({ total: count() }).from(checkinAttempts).where(where)]);
  const items = rows.map(({ t, name }) => ({
    attemptId: t.id, attemptedAt: formatInTimeZone(t.attemptedAt, r.tz), submittedOrderId: t.submittedOrderId,
    submittedScanId: t.submittedScanId,
    result: t.status === 'ACCEPTED' ? 'ACCEPTED' : 'REJECTED', status: t.status, rejectionReason: t.rejectionReason,
    eventStatusAtAttempt: t.eventStatusAtAttempt, eventId: t.eventId, counterId: t.counterIdentifierSnapshot,
    operator: t.operatorNameSnapshot, attendeeName: name, entryId: t.entryId,
  }));
  return { items, total };
}

export async function updateAttemptStatus(id: string, status: 'ACCEPTED' | 'NOT_PERMITTED', rejectionReason?: string) {
  const [attempt] = await db.select().from(checkinAttempts).where(eq(checkinAttempts.id, id)).limit(1);
  if (!attempt) throw notFound('Attempt');
  if (attempt.status === status) return attempt;
  if (status === 'ACCEPTED' && attempt.status !== 'NOT_PERMITTED') {
    throw conflict('Only attempts marked as NOT_PERMITTED can be restored', 'INVALID_STATUS_TRANSITION');
  }
  if (status === 'NOT_PERMITTED' && attempt.status !== 'ACCEPTED') {
    throw conflict('Only ACCEPTED attempts can be marked as not permitted', 'INVALID_STATUS_TRANSITION');
  }

  const [updated] = await db.update(checkinAttempts)
    .set({
      status,
      rejectionReason: status === 'ACCEPTED' ? null : (rejectionReason ?? 'Marked as not permitted by administrator'),
    })
    .where(eq(checkinAttempts.id, id))
    .returning();
  return updated;
}

// ---------------------------------------------------------------- consolidated (per attendee)
export const consolidatedColumns: Column[] = [
  { header: 'Order ID', key: 'orderId' }, { header: 'Attendee Name', key: 'name', width: 26 }, { header: 'Company', key: 'company', width: 24 },
  { header: 'Registration Type', key: 'registrationType' }, { header: 'Meal Preference', key: 'mealPreference' }, { header: 'Contact No.', key: 'contactNo' }, { header: 'Email Id', key: 'email', width: 28 },
  { header: 'Total Entries', key: 'totalEntries' },
  { header: 'First Entry', key: 'firstEntryAt', width: 26 }, { header: 'Last Entry', key: 'lastEntryAt', width: 26 },
];

export async function consolidatedReport(q: ConsolidatedQuery, all: boolean) {
  const r = await range(q);
  const where = and(...entryConds({ eventId: q.eventId, orderId: q.orderId }, r));
  const total = sql<number>`count(*)::int`;
  const lastAt = sql<Date>`max(${entries.scannedAt})`;
  const sortCol = { orderId: attendees.orderId, name: attendees.name, totalEntries: total, lastEntryAt: lastAt }[q.sortBy];
  let query = db.select({
    a: attendees, totalEntries: total,
    firstEntryAt: sql<Date>`min(${entries.scannedAt})`, lastEntryAt: lastAt,
  }).from(entries).innerJoin(attendees, eq(attendees.id, entries.attendeeId)).where(where)
    .groupBy(attendees.id).orderBy(q.sortOrder === 'asc' ? asc(sortCol) : desc(sortCol), asc(attendees.orderId)).$dynamic();
  query = all ? query.limit(EXPORT_ROW_LIMIT) : query.limit(q.pageSize).offset(offsetOf(q.page, q.pageSize));
  const [rows, [{ n }]] = await Promise.all([
    query, db.select({ n: sql<number>`count(distinct ${entries.attendeeId})::int` }).from(entries).where(where),
  ]);
  const items = rows.map((x) => ({
    orderId: x.a.orderId, name: x.a.name, company: x.a.company, registrationType: x.a.registrationType, mealPreference: x.a.mealPreference, contactNo: x.a.contactNo, email: x.a.email,
    totalEntries: x.totalEntries,
    firstEntryAt: formatInTimeZone(new Date(x.firstEntryAt), r.tz), lastEntryAt: formatInTimeZone(new Date(x.lastEntryAt), r.tz),
  }));
  return { items, total: n };
}

// ---------------------------------------------------------------- counter-wise / operator-wise
export const counterColumns: Column[] = [
  { header: 'Counter ID', key: 'counterId' }, { header: 'Operator', key: 'operator', width: 22 },
  { header: 'Enabled', key: 'isEnabled' }, { header: 'Live Status', key: 'liveStatus' },
  { header: 'Entries', key: 'entries' },
  { header: 'Unique Attendees', key: 'uniqueAttendees' }, { header: 'Last Entry At', key: 'lastEntryAt', width: 26 },
];

export async function counterReportRows(
  q: Pick<GroupQuery, 'eventId'> & { from?: string; to?: string },
  preResolved?: { tz: string; from?: Date; to?: Date },
) {
  const r = preResolved ?? await range(q);
  const eventIdParam = q.eventId ?? null;
  const fromIso = r.from ? r.from.toISOString() : null;
  const toIso = r.to ? r.to.toISOString() : null;
  const nowIso = clock.now().toISOString();

  const res = await db.execute<SummaryCounterWiseRow>(sql`
    WITH
      ce AS (
        SELECT e.counter_id,
               count(*)::int AS entries,
               count(distinct e.attendee_id)::int AS unique_attendees,
               max(e.scanned_at) AS last_entry_at
        FROM entries e
        WHERE (${eventIdParam}::uuid IS NULL OR e.event_id = ${eventIdParam}::uuid)
          AND (${fromIso}::timestamptz IS NULL OR e.scanned_at >= ${fromIso}::timestamptz)
          AND (${toIso}::timestamptz IS NULL OR e.scanned_at <= ${toIso}::timestamptz)
        GROUP BY e.counter_id
      ),
      cr AS (
        SELECT ca.counter_id,
               count(*)::int AS rejected_attempts
        FROM checkin_attempts ca
        WHERE ca.status <> 'ACCEPTED'
          AND (${eventIdParam}::uuid IS NULL OR ca.event_id = ${eventIdParam}::uuid)
          AND (${fromIso}::timestamptz IS NULL OR ca.attempted_at >= ${fromIso}::timestamptz)
          AND (${toIso}::timestamptz IS NULL OR ca.attempted_at <= ${toIso}::timestamptz)
        GROUP BY ca.counter_id
      )
    SELECT c.id,
           c.counter_id,
           c.assigned_operator AS operator,
           c.is_enabled,
           CASE WHEN EXISTS (
             SELECT 1 FROM counter_sessions cs
             WHERE cs.counter_id = c.id
               AND cs.status = 'ACTIVE'
               AND cs.expires_at > ${nowIso}::timestamptz
           ) THEN 'ACTIVE' ELSE 'INACTIVE' END AS live_status,
           coalesce(ce.entries, 0)::int AS entries,
           coalesce(ce.unique_attendees, 0)::int AS unique_attendees,
           coalesce(cr.rejected_attempts, 0)::int AS rejected_attempts,
           ce.last_entry_at
    FROM counters c
    LEFT JOIN ce ON ce.counter_id = c.id
    LEFT JOIN cr ON cr.counter_id = c.id
    WHERE (${eventIdParam}::uuid IS NULL OR c.event_id = ${eventIdParam}::uuid)
    ORDER BY c.counter_id ASC
  `);

  return res.rows.map((x) => ({
    id: x.id,
    counterId: x.counter_id,
    operator: x.operator,
    isEnabled: x.is_enabled,
    liveStatus: x.live_status,
    entries: x.entries,
    uniqueAttendees: x.unique_attendees,
    rejectedAttempts: x.rejected_attempts,
    lastEntryAt: x.last_entry_at ? formatInTimeZone(new Date(x.last_entry_at), r.tz) : null,
  }));
}

export const operatorColumns: Column[] = [
  { header: 'Operator', key: 'operator', width: 24 }, { header: 'Entries', key: 'entries' },
  { header: 'Unique Attendees', key: 'uniqueAttendees' }, { header: 'Counters Used', key: 'countersUsed' },
  { header: 'First Entry At', key: 'firstEntryAt', width: 26 }, { header: 'Last Entry At', key: 'lastEntryAt', width: 26 },
];

export async function operatorReportRows(q: Pick<GroupQuery, 'eventId' | 'from' | 'to'>) {
  const r = await range(q);
  const rows = await db.select({
    operator: entries.operatorNameSnapshot, entries: sql<number>`count(*)::int`,
    uniqueAttendees: sql<number>`count(distinct ${entries.attendeeId})::int`,
    countersUsed: sql<number>`count(distinct ${entries.counterIdentifierSnapshot})::int`,
    firstEntryAt: sql<Date>`min(${entries.scannedAt})`, lastEntryAt: sql<Date>`max(${entries.scannedAt})`,
  }).from(entries).where(and(...entryConds({ eventId: q.eventId }, r))).groupBy(entries.operatorNameSnapshot).orderBy(asc(entries.operatorNameSnapshot));
  return rows.map((x) => ({ ...x, firstEntryAt: formatInTimeZone(new Date(x.firstEntryAt), r.tz), lastEntryAt: formatInTimeZone(new Date(x.lastEntryAt), r.tz) }));
}

export async function recentActivity(limit: number) {
  const tz = (await getEvent()).timezone;
  const rows = await db.select().from(checkinAttempts).orderBy(desc(checkinAttempts.attemptedAt)).limit(limit);
  return rows.map((a) => attemptDto(a, tz));
}

export { pageResult };
