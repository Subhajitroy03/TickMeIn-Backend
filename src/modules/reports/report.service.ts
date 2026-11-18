import { and, asc, count, desc, eq, gte, lte, ne, sql, type SQL } from 'drizzle-orm';
import { db } from '../../config/database';
import { attendees, checkinAttempts, counters, entries } from '../../db/schema';
import { conflict, notFound, unprocessable } from '../../utils/app-error';
import { offsetOf, pageResult } from '../../utils/pagination';
import { formatInTimeZone, parseRangeBoundary } from '../../utils/time';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { getEvent, toEventDto } from '../events/event.service';
import { sweepExpiredSessions } from '../sessions/session.service';
import type { AttemptsQuery, ConsolidatedQuery, EntriesQuery, Filters, GroupQuery } from './report.schemas';
import type { Column } from './export';

export const EXPORT_ROW_LIMIT = 50_000;

async function range(q: { from?: string; to?: string }) {
  const ev = await getEvent();
  const from = q.from ? parseRangeBoundary(q.from, ev.timezone, false) : undefined;
  const to = q.to ? parseRangeBoundary(q.to, ev.timezone, true) : undefined;
  if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) throw unprocessable('Invalid date range', 'INVALID_DATE_RANGE');
  if (from && to && from > to) throw unprocessable('"from" must not be after "to"', 'INVALID_DATE_RANGE');
  return { tz: ev.timezone, from, to };
}

const entryConds = (q: Filters, r: { from?: Date; to?: Date }): SQL[] => [
  ...(q.eventDay ? [eq(entries.eventDay, q.eventDay)] : []),
  ...(q.counterId ? [eq(entries.counterIdentifierSnapshot, q.counterId)] : []),
  ...(q.operator ? [eq(entries.operatorNameSnapshot, q.operator)] : []),
  ...(q.orderId ? [eq(entries.orderIdSnapshot, q.orderId)] : []),
  ...(r.from ? [gte(entries.scannedAt, r.from)] : []),
  ...(r.to ? [lte(entries.scannedAt, r.to)] : []),
];
const attemptConds = (q: Filters, r: { from?: Date; to?: Date }): SQL[] => [
  ...(q.eventDay ? [eq(checkinAttempts.eventDay, q.eventDay)] : []),
  ...(q.counterId ? [eq(checkinAttempts.counterIdentifierSnapshot, q.counterId)] : []),
  ...(q.operator ? [eq(checkinAttempts.operatorNameSnapshot, q.operator)] : []),
  ...(q.orderId ? [eq(checkinAttempts.submittedOrderId, q.orderId)] : []),
  ...(r.from ? [gte(checkinAttempts.attemptedAt, r.from)] : []),
  ...(r.to ? [lte(checkinAttempts.attemptedAt, r.to)] : []),
];

// ---------------------------------------------------------------- summary / dashboard
export async function summary(filter: { eventDay?: 'DAY_1' | 'DAY_2' } = {}) {
  await sweepExpiredSessions();
  const event = await getEvent();
  const ec = entryConds({ eventDay: filter.eventDay }, {});
  const ac = attemptConds({ eventDay: filter.eventDay }, {});
  const [[reg], [ent], [att], byStatus, [cnt], counterWise, recentEntries, recentInvalid] = await Promise.all([
    db.select({ n: count() }).from(attendees),
    db.select({
      total: count(),
      // DISTINCT over the whole filtered set: never Day1-unique + Day2-unique.
      uniqueAttendees: sql<number>`count(distinct ${entries.attendeeId})::int`,
      day1: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_1')::int`,
      day2: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_2')::int`,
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
    }).from(counters),
    counterReportRows({ eventDay: filter.eventDay }, {}),
    db.select().from(entries).where(and(...ec)).orderBy(desc(entries.scannedAt)).limit(20),
    db.select().from(checkinAttempts).where(and(eq(checkinAttempts.status, 'INVALID_CODE'), ...ac)).orderBy(desc(checkinAttempts.attemptedAt)).limit(20),
  ]);
  return {
    event: toEventDto(event),
    filter: { eventDay: filter.eventDay ?? null },
    attendees: { totalRegistered: reg.n },
    entries: { total: ent.total, day1: ent.day1, day2: ent.day2, uniqueAttendees: ent.uniqueAttendees },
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
  { header: 'Order ID', key: 'orderId' }, { header: 'Attendee Name', key: 'attendeeName', width: 26 },
  { header: 'Company', key: 'company', width: 24 }, { header: 'Registration Type', key: 'registrationType' }, { header: 'Meal Preference', key: 'mealPreference' },
  { header: 'Result', key: 'result' },
  { header: 'Contact No.', key: 'contactNo' }, { header: 'Email Id', key: 'email', width: 28 },
  { header: 'Event Day', key: 'eventDay' }, { header: 'Counter ID', key: 'counterId' }, { header: 'Device ID', key: 'deviceId' },
  { header: 'Operator', key: 'operator', width: 22 }, { header: 'Scanned At', key: 'scannedAt', width: 26 },
  { header: 'Entry Transaction ID', key: 'entryId', width: 38 },
];
export const entryColumns = ENTRY_COLUMNS;

export async function entriesReport(q: EntriesQuery, all: boolean) {
  const r = await range(q);
  const where = and(...entryConds(q, r));
  const sortCol = { scannedAt: entries.scannedAt, orderId: entries.orderIdSnapshot, name: entries.attendeeNameSnapshot,
    eventDay: entries.eventDay, counterId: entries.counterIdentifierSnapshot, operator: entries.operatorNameSnapshot }[q.sortBy];
  const order = q.sortOrder === 'asc' ? asc(sortCol) : desc(sortCol);
  let query = db.select({ e: entries, a: attendees, t: checkinAttempts }).from(entries).innerJoin(attendees, eq(attendees.id, entries.attendeeId))
    .leftJoin(checkinAttempts, eq(checkinAttempts.entryId, entries.id))
    .where(where).orderBy(order, desc(entries.id)).$dynamic();
  query = all ? query.limit(EXPORT_ROW_LIMIT) : query.limit(q.pageSize).offset(offsetOf(q.page, q.pageSize));
  const [rows, [{ total }]] = await Promise.all([query, db.select({ total: count() }).from(entries).where(where)]);
  const items = rows.map(({ e, a, t }) => ({
    entryId: e.id, orderId: e.orderIdSnapshot, attendeeName: e.attendeeNameSnapshot, company: a.company,
    registrationType: a.registrationType, mealPreference: a.mealPreference,
    result: t?.status === 'ACCEPTED' ? 'ACCEPTED' : 'REJECTED',
    contactNo: a.contactNo, email: a.email, eventDay: e.eventDay,
    counterId: e.counterIdentifierSnapshot, deviceId: e.deviceIdSnapshot, operator: e.operatorNameSnapshot,
    scannedAt: formatInTimeZone(e.scannedAt, r.tz),
  }));
  return { items, total };
}

// ---------------------------------------------------------------- attempts report
export const attemptColumns: Column[] = [
  { header: 'Attempt ID', key: 'attemptId', width: 38 }, { header: 'Attempted At', key: 'attemptedAt', width: 26 },
  { header: 'Submitted Order ID', key: 'submittedOrderId', width: 22 }, { header: 'Result', key: 'result' },
  { header: 'Status', key: 'status', width: 32 }, { header: 'Rejection Reason', key: 'rejectionReason', width: 40 },
  { header: 'Event Status At Attempt', key: 'eventStatusAtAttempt' }, { header: 'Event Day', key: 'eventDay' },
  { header: 'Counter ID', key: 'counterId' }, { header: 'Device ID', key: 'deviceId' }, { header: 'Operator', key: 'operator', width: 22 },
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
    result: t.status === 'ACCEPTED' ? 'ACCEPTED' : 'REJECTED', status: t.status, rejectionReason: t.rejectionReason,
    eventStatusAtAttempt: t.eventStatusAtAttempt, eventDay: t.eventDay, counterId: t.counterIdentifierSnapshot,
    deviceId: t.deviceIdSnapshot, operator: t.operatorNameSnapshot, attendeeName: name, entryId: t.entryId,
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
  { header: 'Day 1 Entries', key: 'day1Entries' }, { header: 'Day 2 Entries', key: 'day2Entries' }, { header: 'Total Entries', key: 'totalEntries' },
  { header: 'First Entry', key: 'firstEntryAt', width: 26 }, { header: 'Last Entry', key: 'lastEntryAt', width: 26 },
];

export async function consolidatedReport(q: ConsolidatedQuery, all: boolean) {
  const r = await range(q);
  const where = and(...entryConds({ eventDay: q.eventDay, orderId: q.orderId }, r));
  const total = sql<number>`count(*)::int`;
  const lastAt = sql<Date>`max(${entries.scannedAt})`;
  const sortCol = { orderId: attendees.orderId, name: attendees.name, totalEntries: total, lastEntryAt: lastAt }[q.sortBy];
  let query = db.select({
    a: attendees, totalEntries: total,
    day1Entries: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_1')::int`,
    day2Entries: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_2')::int`,
    firstEntryAt: sql<Date>`min(${entries.scannedAt})`, lastEntryAt: lastAt,
  }).from(entries).innerJoin(attendees, eq(attendees.id, entries.attendeeId)).where(where)
    .groupBy(attendees.id).orderBy(q.sortOrder === 'asc' ? asc(sortCol) : desc(sortCol), asc(attendees.orderId)).$dynamic();
  query = all ? query.limit(EXPORT_ROW_LIMIT) : query.limit(q.pageSize).offset(offsetOf(q.page, q.pageSize));
  const [rows, [{ n }]] = await Promise.all([
    query, db.select({ n: sql<number>`count(distinct ${entries.attendeeId})::int` }).from(entries).where(where),
  ]);
  const items = rows.map((x) => ({
    orderId: x.a.orderId, name: x.a.name, company: x.a.company, registrationType: x.a.registrationType, mealPreference: x.a.mealPreference, contactNo: x.a.contactNo, email: x.a.email,
    day1Entries: x.day1Entries, day2Entries: x.day2Entries, totalEntries: x.totalEntries,
    firstEntryAt: formatInTimeZone(new Date(x.firstEntryAt), r.tz), lastEntryAt: formatInTimeZone(new Date(x.lastEntryAt), r.tz),
  }));
  return { items, total: n };
}

// ---------------------------------------------------------------- counter-wise / operator-wise
export const counterColumns: Column[] = [
  { header: 'Counter ID', key: 'counterId' }, { header: 'Device ID', key: 'deviceId' }, { header: 'Operator', key: 'operator', width: 22 },
  { header: 'Enabled', key: 'isEnabled' }, { header: 'Live Status', key: 'liveStatus' },
  { header: 'Entries', key: 'entries' }, { header: 'Day 1 Entries', key: 'day1Entries' }, { header: 'Day 2 Entries', key: 'day2Entries' },
  { header: 'Unique Attendees', key: 'uniqueAttendees' }, { header: 'Last Entry At', key: 'lastEntryAt', width: 26 },
];

export async function counterReportRows(q: Pick<GroupQuery, 'eventDay'> & { from?: string; to?: string }, _unused: object = {}) {
  void _unused;
  const r = await range(q);
  const join = and(eq(entries.counterId, counters.id), ...entryConds({ eventDay: q.eventDay }, r));
  const rows = await db.select({
    c: counters, entries: sql<number>`count(${entries.id})::int`,
    day1Entries: sql<number>`count(${entries.id}) filter (where ${entries.eventDay} = 'DAY_1')::int`,
    day2Entries: sql<number>`count(${entries.id}) filter (where ${entries.eventDay} = 'DAY_2')::int`,
    uniqueAttendees: sql<number>`count(distinct ${entries.attendeeId})::int`,
    lastEntryAt: sql<Date | null>`max(${entries.scannedAt})`,
  }).from(counters).leftJoin(entries, join).groupBy(counters.id).orderBy(asc(counters.counterId));
  const rejected = await db.select({ counterId: checkinAttempts.counterId, n: count() }).from(checkinAttempts)
    .where(and(ne(checkinAttempts.status, 'ACCEPTED'), ...attemptConds({ eventDay: q.eventDay }, r))).groupBy(checkinAttempts.counterId);
  const rejMap = new Map(rejected.map((x) => [x.counterId, x.n]));
  return rows.map((x) => ({
    id: x.c.id, counterId: x.c.counterId, deviceId: x.c.deviceId, operator: x.c.assignedOperator,
    isEnabled: x.c.isEnabled, liveStatus: x.c.liveStatus, entries: x.entries, day1Entries: x.day1Entries, day2Entries: x.day2Entries,
    uniqueAttendees: x.uniqueAttendees, rejectedAttempts: rejMap.get(x.c.id) ?? 0,
    lastEntryAt: x.lastEntryAt ? formatInTimeZone(new Date(x.lastEntryAt), r.tz) : null,
  }));
}

export const operatorColumns: Column[] = [
  { header: 'Operator', key: 'operator', width: 24 }, { header: 'Entries', key: 'entries' }, { header: 'Day 1 Entries', key: 'day1Entries' },
  { header: 'Day 2 Entries', key: 'day2Entries' }, { header: 'Unique Attendees', key: 'uniqueAttendees' }, { header: 'Counters Used', key: 'countersUsed' },
  { header: 'First Entry At', key: 'firstEntryAt', width: 26 }, { header: 'Last Entry At', key: 'lastEntryAt', width: 26 },
];

export async function operatorReportRows(q: Pick<GroupQuery, 'eventDay' | 'from' | 'to'>) {
  const r = await range(q);
  const rows = await db.select({
    operator: entries.operatorNameSnapshot, entries: sql<number>`count(*)::int`,
    day1Entries: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_1')::int`,
    day2Entries: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_2')::int`,
    uniqueAttendees: sql<number>`count(distinct ${entries.attendeeId})::int`,
    countersUsed: sql<number>`count(distinct ${entries.counterIdentifierSnapshot})::int`,
    firstEntryAt: sql<Date>`min(${entries.scannedAt})`, lastEntryAt: sql<Date>`max(${entries.scannedAt})`,
  }).from(entries).where(and(...entryConds({ eventDay: q.eventDay }, r))).groupBy(entries.operatorNameSnapshot).orderBy(asc(entries.operatorNameSnapshot));
  return rows.map((x) => ({ ...x, firstEntryAt: formatInTimeZone(new Date(x.firstEntryAt), r.tz), lastEntryAt: formatInTimeZone(new Date(x.lastEntryAt), r.tz) }));
}

export async function recentActivity(limit: number) {
  const tz = (await getEvent()).timezone;
  const rows = await db.select().from(checkinAttempts).orderBy(desc(checkinAttempts.attemptedAt)).limit(limit);
  return rows.map((a) => attemptDto(a, tz));
}

export { pageResult };
