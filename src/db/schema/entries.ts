import { pgTable, uuid, varchar, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { attendees } from './attendees';
import { counters } from './counters';
import { events } from './events';
import { counterSessions } from './counter-sessions';
import { eventDayEnum } from './enums';

/**
 * One row per accepted scan. Deliberately NO unique constraint on (attendee_id, event_day):
 * a barcode is not a one-time ticket. Only an identical idempotency retry is deduplicated.
 */
export const entries = pgTable(
  'entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    attendeeId: uuid('attendee_id').notNull().references(() => attendees.id, { onDelete: 'restrict' }),
    counterId: uuid('counter_id').notNull().references(() => counters.id, { onDelete: 'restrict' }),
    eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
    sessionId: uuid('session_id').notNull().references(() => counterSessions.id, { onDelete: 'restrict' }),
    eventDay: eventDayEnum('event_day').notNull(),
    orderIdSnapshot: varchar('order_id_snapshot', { length: 100 }).notNull(),
    attendeeNameSnapshot: varchar('attendee_name_snapshot', { length: 255 }).notNull(),
    operatorNameSnapshot: varchar('operator_name_snapshot', { length: 150 }).notNull(),
    deviceIdSnapshot: varchar('device_id_snapshot', { length: 100 }).notNull(),
    counterIdentifierSnapshot: varchar('counter_identifier_snapshot', { length: 50 }).notNull(),
    idempotencyKey: varchar('idempotency_key', { length: 128 }).notNull(),
    scannedAt: timestamp('scanned_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('entries_counter_idempotency_uq').on(t.counterId, t.idempotencyKey),
    index('entries_attendee_scanned_idx').on(t.attendeeId, t.scannedAt),
    index('entries_counter_scanned_idx').on(t.counterId, t.scannedAt),
    index('entries_event_day_idx').on(t.eventDay),
    index('entries_scanned_at_idx').on(t.scannedAt),
    index('entries_operator_idx').on(t.operatorNameSnapshot),
  ],
);

export type Entry = typeof entries.$inferSelect;
