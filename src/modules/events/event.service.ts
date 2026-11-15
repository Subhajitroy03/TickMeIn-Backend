import { asc, eq } from 'drizzle-orm';
import { db, type DbOrTx } from '../../config/database';
import { events, type EventRow } from '../../db/schema';
import { conflict, notFound, unprocessable } from '../../utils/app-error';

export async function getEvent(dbOrTx: DbOrTx = db): Promise<EventRow> {
  const [e] = await dbOrTx.select().from(events).orderBy(asc(events.createdAt)).limit(1);
  if (!e) throw notFound('Event');
  return e;
}

export const toEventDto = (e: EventRow) => ({
  id: e.id, eventName: e.eventName, day1Date: e.day1Date, day2Date: e.day2Date,
  timezone: e.timezone, status: e.status, createdAt: e.createdAt, updatedAt: e.updatedAt,
});

export async function createEvent(input: { eventName: string; day1Date: string; day2Date: string; timezone: string }) {
  const existing = await db.select({ id: events.id }).from(events).limit(1);
  if (existing.length > 0) throw conflict('An event already exists', 'EVENT_ALREADY_EXISTS');
  if (input.day2Date <= input.day1Date) throw unprocessable('Day 2 must be after Day 1', 'INVALID_EVENT_DATES');
  const [row] = await db.insert(events).values({
    eventName: input.eventName,
    day1Date: input.day1Date,
    day2Date: input.day2Date,
    timezone: input.timezone,
    status: 'INACTIVE',
  }).returning();
  return row;
}

export async function updateEvent(input: { eventName?: string; day1Date?: string; day2Date?: string; timezone?: string }) {
  const current = await getEvent();
  const day1 = input.day1Date ?? current.day1Date;
  const day2 = input.day2Date ?? current.day2Date;
  if (day2 <= day1) throw unprocessable('Day 2 must be after Day 1', 'INVALID_EVENT_DATES');
  const [row] = await db.update(events).set({
    ...(input.eventName !== undefined && { eventName: input.eventName }),
    day1Date: day1, day2Date: day2,
    ...(input.timezone !== undefined && { timezone: input.timezone }),
  }).where(eq(events.id, current.id)).returning();
  return row;
}

/**
 * A plain UPDATE takes the row's exclusive lock. Check-in transactions hold FOR SHARE on this row,
 * so activation/deactivation is serialized against scans: once this commits, no later scan can
 * be accepted under the old status, and scans already inside a transaction finish first.
 */
export async function setEventStatus(status: 'ACTIVE' | 'INACTIVE') {
  const current = await getEvent();
  const [row] = await db.update(events).set({ status }).where(eq(events.id, current.id)).returning();
  return row;
}
