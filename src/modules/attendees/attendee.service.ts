import { and, asc, count, desc, eq, ilike, ne, or, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import { attendees, checkinAttempts, entries, type Attendee } from '../../db/schema';
import { conflict, notFound } from '../../utils/app-error';
import { isUniqueViolation } from '../../utils/db-errors';
import { offsetOf, pageResult } from '../../utils/pagination';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { getEvent } from '../events/event.service';

export const toAttendeeDto = (a: Attendee, extra: Record<string, unknown> = {}) => ({
  id: a.id, orderId: a.orderId, name: a.name, company: a.company, contactNo: a.contactNo,
  registrationType: a.registrationType, email: a.email, mealPreference: a.mealPreference,
  createdAt: a.createdAt, updatedAt: a.updatedAt, ...extra,
});

const like = (s: string) => `%${s.replace(/[%_\\]/g, '\\$&')}%`;
const entryCountSql = sql<number>`(SELECT count(*)::int FROM entries e WHERE e.attendee_id = ${attendees.id})`;

export async function listAttendees(q: {
  page: number; pageSize: number; q?: string; orderId?: string; name?: string; contactNo?: string; registrationType?: string;
  sortBy: 'orderId' | 'name' | 'company' | 'registrationType' | 'createdAt'; sortOrder: 'asc' | 'desc';
}) {
  const conds = [];
  if (q.q) conds.push(or(ilike(attendees.orderId, like(q.q)), ilike(attendees.name, like(q.q)), ilike(attendees.contactNo, like(q.q))));
  if (q.orderId) conds.push(ilike(attendees.orderId, like(q.orderId)));
  if (q.name) conds.push(ilike(attendees.name, like(q.name)));
  if (q.contactNo) conds.push(ilike(attendees.contactNo, like(q.contactNo)));
  if (q.registrationType) conds.push(ilike(attendees.registrationType, like(q.registrationType)));
  const where = conds.length ? and(...conds) : undefined;
  const col = { orderId: attendees.orderId, name: attendees.name, company: attendees.company, registrationType: attendees.registrationType, createdAt: attendees.createdAt }[q.sortBy];
  const [rows, [{ total }]] = await Promise.all([
    db.select({ a: attendees, entryCount: entryCountSql }).from(attendees).where(where)
      .orderBy(q.sortOrder === 'asc' ? asc(col) : desc(col), asc(attendees.orderId))
      .limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(attendees).where(where),
  ]);
  return pageResult(rows.map((r) => toAttendeeDto(r.a, { entryCount: r.entryCount })), total, q.page, q.pageSize);
}

async function getOr404(id: string) {
  const [a] = await db.select().from(attendees).where(eq(attendees.id, id));
  if (!a) throw notFound('Attendee');
  return a;
}

export async function getAttendeeDetails(id: string) {
  const a = await getOr404(id);
  const tz = (await getEvent()).timezone;
  const [[stats], recent] = await Promise.all([
    db.select({
      totalEntries: count(),
      day1Entries: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_1')::int`,
      day2Entries: sql<number>`count(*) filter (where ${entries.eventDay} = 'DAY_2')::int`,
      firstEntryAt: sql<Date | null>`min(${entries.scannedAt})`,
      lastEntryAt: sql<Date | null>`max(${entries.scannedAt})`,
    }).from(entries).where(eq(entries.attendeeId, id)),
    db.select().from(entries).where(eq(entries.attendeeId, id)).orderBy(desc(entries.scannedAt)).limit(20),
  ]);
  return toAttendeeDto(a, { entryStats: stats, recentEntries: recent.map((e) => entryDto(e, tz)) });
}

export async function createAttendee(input: { orderId: string; name: string; company?: string | null; contactNo?: string | null; registrationType?: string | null; email?: string | null; mealPreference?: 'VEG' | 'NON_VEG' | null }) {
  try {
    const [a] = await db.insert(attendees).values({
      orderId: input.orderId, name: input.name, company: input.company ?? null,
      contactNo: input.contactNo ?? null, registrationType: input.registrationType ?? null, email: input.email ?? null,
      mealPreference: input.mealPreference ?? null,
    }).returning();
    return toAttendeeDto(a);
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(`Order ID "${input.orderId}" already exists`, 'DUPLICATE_ORDER_ID');
    throw err;
  }
}

export async function updateAttendee(id: string, input: Partial<{ orderId: string; name: string; company: string | null; contactNo: string | null; registrationType: string | null; email: string | null; mealPreference: 'VEG' | 'NON_VEG' | null }>) {
  await getOr404(id);
  const set = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  try {
    const [a] = await db.update(attendees).set(set).where(eq(attendees.id, id)).returning();
    return toAttendeeDto(a);
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict(`Order ID "${input.orderId}" already exists`, 'DUPLICATE_ORDER_ID');
    throw err;
  }
}

/** Attendees with any entry or linked attempt are protected: deleting them would orphan audit history. */
export async function deleteAttendee(id: string) {
  await getOr404(id);
  const [[e], [t]] = await Promise.all([
    db.select({ n: count() }).from(entries).where(eq(entries.attendeeId, id)),
    db.select({ n: count() }).from(checkinAttempts).where(eq(checkinAttempts.attendeeId, id)),
  ]);
  if (e.n > 0 || t.n > 0) {
    throw conflict('Attendee has check-in history and cannot be deleted; audit records must be preserved', 'ATTENDEE_HAS_HISTORY',
      { entries: e.n, attempts: t.n });
  }
  await db.delete(attendees).where(eq(attendees.id, id)); // FK RESTRICT is the backstop against races
  return { deleted: true };
}

export async function attendeeActivity(id: string, q: { page: number; pageSize: number }) {
  const a = await getOr404(id);
  const tz = (await getEvent()).timezone;
  const [rows, [{ total }], rejected] = await Promise.all([
    db.select().from(entries).where(eq(entries.attendeeId, id)).orderBy(desc(entries.scannedAt)).limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(entries).where(eq(entries.attendeeId, id)),
    // Rejections never carry an attendee_id (the lookup is skipped or fails), so they are identified by the submitted Order ID.
    db.select().from(checkinAttempts)
      .where(and(eq(checkinAttempts.submittedOrderId, a.orderId), ne(checkinAttempts.status, 'ACCEPTED')))
      .orderBy(desc(checkinAttempts.attemptedAt)).limit(200),
  ]);
  return {
    attendee: toAttendeeDto(a),
    entries: pageResult(rows.map((e) => entryDto(e, tz)), total, q.page, q.pageSize),
    rejectedAttempts: rejected.map((r) => attemptDto(r, tz)),
  };
}
