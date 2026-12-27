import { and, asc, count, desc, eq, gte, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { db } from '../../config/database';
import { attendees, checkinAttempts, counters, entries } from '../../db/schema';
import { conflict, notFound, unprocessable } from '../../utils/app-error';
import { offsetOf, pageResult } from '../../utils/pagination';
import { formatInTimeZone, parseRangeBoundary } from '../../utils/time';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { getEvent, getEventById, toEventDto } from '../events/event.service';
import { sweepExpiredSessions } from '../sessions/session.service';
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
export async function summary(filter: { eventId?: string } = {}) {
  await sweepExpiredSessions();
  const event = filter.eventId ? await getEventById(filter.eventId) : await getEvent();
  const ec = entryConds({ eventId: filter.eventId }, {});
  const ac = attemptConds({ eventId: filter.eventId }, {});
  const attendeeWhere = and(isNull(attendees.archivedAt), ...(filter.eventId ? [eq(attendees.eventId, filter.eventId)] : []));
  const counterWhere = filter.eventId ? eq(counters.eventId, filter.eventId) : undefined;
  const [[reg], [ent], [att], byStatus, [cnt], counterWise, recentEntries, recentInvalid] = await Promise.all([
    db.select({ n: count() }).from(attendees).where(attendeeWhere),
    db.select({
      total: count(),
      uniqueAttendees: sql<number>`count(distinct ${entries.attendeeId})::int`,
    }).from(entries).where(and(...ec)),
    db.select({
      total: count(),
      accepted: sql<number>`count(*) filter (where ${checkinAttempts.status} = 'ACCEPTED')::int`,
      rejected: sql<number>`count(*) filter (where ${checkinAttempts.status} <> 'ACCEPTED')::int`,
    }).from(checkinAttempts).where(and(...ac)),
    db.select({ status: checkinAttempts.status, n: count() }).from(checkinAttempts).where(and(...ac)).groupBy(checkinAttempts.status),
    db.select({
      total: count(),
      active: sql<number>`count(*) filter (where ${counters.liveStatus} = 'ACTIVE')::int`,
      inactive: sql<number>`count(*) filter (where ${counters.liveStatus} = 'INACTIVE')::int`,
      enabled: sql<number>`count(*) filter (where ${counters.isEnabled})::int`,
      disabled: sql<number>`count(*) filter (where not ${counters.isEnabled})::int`,
    }).from(counters).where(counterWhere),
    counterReportRows({ eventId: filter.eventId }, {}),
    db.select().from(entries).where(and(...ec)).orderBy(desc(entries.scannedAt)).limit(20),
    db.select().from(checkinAttempts).where(and(eq(checkinAttempts.status, 'INVALID_CODE'), ...ac)).orderBy(desc(checkinAttempts.attemptedAt)).limit(20),
  ]);
  return {
    event: toEventDto(event),
    filter: { eventId: filter.eventId ?? null },
    attendees: { totalRegistered: reg.n },
    entries: { total: ent.total, uniqueAttendees: ent.uniqueAttendees },
    attempts: { total: att.total, accepted: att.accepted, rejected: att.rejected,
      byStatus: Object.fromEntries(byStatus.map((s) => [s.status, s.n])) },
    counters: cnt,
    counterWise,
    recentActivity: recentEntries.map((e) => entryDto(e, event.timezone)),
    recentInvalidAttempts: recentInvalid.map((a) => attemptDto(a, event.timezone)),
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

export async function counterReportRows(q: Pick<GroupQuery, 'eventId'> & { from?: string; to?: string }, _unused: object = {}) {
  void _unused;
  const r = await range(q);
  const join = and(eq(entries.counterId, counters.id), ...entryConds({ eventId: q.eventId }, r));
  const rows = await db.select({
    c: counters, entries: sql<number>`count(${entries.id})::int`,
    uniqueAttendees: sql<number>`count(distinct ${entries.attendeeId})::int`,
    lastEntryAt: sql<Date | null>`max(${entries.scannedAt})`,
  }).from(counters).leftJoin(entries, join)
    .where(q.eventId ? eq(counters.eventId, q.eventId) : undefined)
    .groupBy(counters.id).orderBy(asc(counters.counterId));
  const rejected = await db.select({ counterId: checkinAttempts.counterId, n: count() }).from(checkinAttempts)
    .where(and(ne(checkinAttempts.status, 'ACCEPTED'), ...attemptConds({ eventId: q.eventId }, r))).groupBy(checkinAttempts.counterId);
  const rejMap = new Map(rejected.map((x) => [x.counterId, x.n]));
  return rows.map((x) => ({
    id: x.c.id, counterId: x.c.counterId, operator: x.c.assignedOperator,
    isEnabled: x.c.isEnabled, liveStatus: x.c.liveStatus, entries: x.entries,
    uniqueAttendees: x.uniqueAttendees, rejectedAttempts: rejMap.get(x.c.id) ?? 0,
    lastEntryAt: x.lastEntryAt ? formatInTimeZone(new Date(x.lastEntryAt), r.tz) : null,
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
