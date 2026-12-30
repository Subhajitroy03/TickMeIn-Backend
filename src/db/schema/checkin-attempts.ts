import { pgTable, uuid, varchar, timestamp, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { attendees } from './attendees';
import { counters } from './counters';
import { events } from './events';
import { counterSessions } from './counter-sessions';
import { entries } from './entries';

export const ATTEMPT_STATUSES = [
  'ACCEPTED',
  'INVALID_CODE',
  'EVENT_INACTIVE',
  'COUNTER_DISABLED',
  'COUNTER_INACTIVE',
  'NOT_PERMITTED',
  'UNAUTHORIZED',
  'SERVER_ERROR',
] as const;
export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

/** Audit log. A DB trigger (see migrations) rejects UPDATE; deletes cascade with parent records. */
export const checkinAttempts = pgTable(
  'checkin_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    submittedOrderId: varchar('submitted_order_id', { length: 255 }),
    submittedScanId: varchar('submitted_scan_id', { length: 255 }),
    attendeeId: uuid('attendee_id').references(() => attendees.id, { onDelete: 'restrict' }),
    eventId: uuid('event_id').references(() => events.id, { onDelete: 'cascade' }),
    counterId: uuid('counter_id').references(() => counters.id, { onDelete: 'cascade' }),
    sessionId: uuid('session_id').references(() => counterSessions.id, { onDelete: 'cascade' }),
    operatorNameSnapshot: varchar('operator_name_snapshot', { length: 150 }),
    counterIdentifierSnapshot: varchar('counter_identifier_snapshot', { length: 50 }),
    eventStatusAtAttempt: varchar('event_status_at_attempt', { length: 20 }),
    status: varchar('status', { length: 50 }).notNull().$type<AttemptStatus>(),
    rejectionReason: varchar('rejection_reason', { length: 255 }),
    idempotencyKey: varchar('idempotency_key', { length: 128 }),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull(),
    entryId: uuid('entry_id').references(() => entries.id, { onDelete: 'cascade' }),
  },
  (t) => [
    // NULLs are distinct, so unauthenticated rows (counter_id NULL) never collide.
    uniqueIndex('attempts_counter_idempotency_uq').on(t.counterId, t.idempotencyKey),
    index('attempts_attempted_at_idx').on(t.attemptedAt),
    index('attempts_event_attempted_idx').on(t.eventId, t.attemptedAt),
    index('attempts_event_status_attempted_idx').on(t.eventId, t.status, t.attemptedAt),
    index('attempts_status_idx').on(t.status),
    index('attempts_order_idx').on(t.submittedOrderId),
    index('attempts_scan_idx').on(t.submittedScanId),
    index('attempts_counter_idx').on(t.counterId, t.attemptedAt),
    index('attempts_attendee_idx').on(t.attendeeId),
  ],
);

export type CheckinAttempt = typeof checkinAttempts.$inferSelect;
