import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { db, type DbOrTx } from '../../config/database';
import { events, type EventRow } from '../../db/schema';
import { notFound } from '../../utils/app-error';

export async function listEvents() {
  return db.select().from(events).orderBy(sql`CASE WHEN ${events.status} = 'ACTIVE' THEN 0 ELSE 1 END`, desc(events.createdAt));
}

export async function getEventById(id: string, dbOrTx: DbOrTx = db): Promise<EventRow> {
  const [event] = await dbOrTx.select().from(events).where(eq(events.id, id)).limit(1);
  if (!event) throw notFound('Event');
  return event;
}

export async function getActiveEvent(dbOrTx: DbOrTx = db): Promise<EventRow | null> {
  const [event] = await dbOrTx.select().from(events).where(eq(events.status, 'ACTIVE')).limit(1);
  return event ?? null;
}

/** Returns the active event, or the most recently created event when none is active. */
export async function getEvent(dbOrTx: DbOrTx = db): Promise<EventRow> {
  const active = await getActiveEvent(dbOrTx);
  if (active) return active;
  const [event] = await dbOrTx.select().from(events).orderBy(desc(events.createdAt)).limit(1);
  if (!event) throw notFound('Event');
  return event;
}

export const toEventDto = (e: EventRow) => ({
  id: e.id, eventName: e.eventName, eventDate: e.eventDate,
  timezone: e.timezone, status: e.status, codeFormat: e.codeFormat, createdAt: e.createdAt, updatedAt: e.updatedAt,
});

export async function createEvent(input: { eventName: string; eventDate: string; timezone: string }) {
  const [row] = await db.insert(events).values({
    eventName: input.eventName,
    eventDate: input.eventDate,
    timezone: input.timezone,
    status: 'INACTIVE',
  }).returning();
  return row;
}

export async function updateEvent(id: string, input: { eventName?: string; eventDate?: string; timezone?: string }) {
  await getEventById(id);
  const [row] = await db.update(events).set(input).where(eq(events.id, id)).returning();
  return row;
}

/**
 * Serializes activations. The partial unique index remains the final safeguard if another writer
 * does not use this service.
 */
export async function setEventStatus(id: string, status: 'ACTIVE' | 'INACTIVE') {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(24112026)`);
    // Block new RowShareLock (SELECT ... FOR SHARE) check-ins FIFO so continuous scans cannot starve updates.
    await tx.execute(sql`LOCK TABLE events IN EXCLUSIVE MODE`);
    const event = await getEventById(id, tx);
    if (status === 'ACTIVE') {
      await tx.update(events).set({ status: 'INACTIVE' })
        .where(and(ne(events.id, event.id), eq(events.status, 'ACTIVE')));
    }
    const [row] = await tx.update(events).set({ status }).where(eq(events.id, event.id)).returning();
    return row;
  });
}
