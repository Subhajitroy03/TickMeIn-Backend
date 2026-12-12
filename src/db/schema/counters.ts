import { pgTable, uuid, varchar, boolean, timestamp } from 'drizzle-orm/pg-core';
import { liveStatusEnum } from './enums';
import { events } from './events';

export const counters = pgTable('counters', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  counterId: varchar('counter_id', { length: 50 }).notNull().unique(),
  deviceId: varchar('device_id', { length: 100 }).notNull().unique(),
  loginId: varchar('login_id', { length: 100 }).notNull().unique(),
  passwordHash: varchar('password_hash', { length: 100 }).notNull(),
  assignedOperator: varchar('assigned_operator', { length: 150 }).notNull(),
  /** Administrator permission to operate. NOT the same thing as live_status. */
  isEnabled: boolean('is_enabled').notNull().default(true),
  /** Derived from the existence of a valid session; maintained by the session service. */
  liveStatus: liveStatusEnum('live_status').notNull().default('INACTIVE'),
  /** One active session per counter unless the admin explicitly permits more. */
  allowMultipleSessions: boolean('allow_multiple_sessions').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export type Counter = typeof counters.$inferSelect;
