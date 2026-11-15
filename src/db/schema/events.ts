import { pgTable, uuid, varchar, date, timestamp } from 'drizzle-orm/pg-core';
import { eventStatusEnum } from './enums';

export const events = pgTable('events', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventName: varchar('event_name', { length: 200 }).notNull(),
  day1Date: date('day_1_date', { mode: 'string' }).notNull(),
  day2Date: date('day_2_date', { mode: 'string' }).notNull(),
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Kolkata'),
  status: eventStatusEnum('status').notNull().default('INACTIVE'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export type EventRow = typeof events.$inferSelect;
