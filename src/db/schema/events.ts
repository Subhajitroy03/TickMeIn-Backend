import { sql } from 'drizzle-orm';
import { pgTable, uuid, varchar, date, timestamp, uniqueIndex, jsonb, integer, text } from 'drizzle-orm/pg-core';
import { eventStatusEnum } from './enums';

export const events = pgTable('events', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventName: varchar('event_name', { length: 200 }).notNull(),
  eventDate: date('event_date', { mode: 'string' }).notNull(),
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Kolkata'),
  status: eventStatusEnum('status').notNull().default('INACTIVE'),
  orderIdConfig: jsonb('order_id_config').$type<Record<string, unknown>>().notNull()
    .default({ preset: 'random_alphanumeric', method: 'random', length: 8, uppercase: true, lowercase: false, numbers: true, specialCharacters: false, prefix: '', separator: '' }),
  codeFormat: varchar('code_format', { length: 10 }).$type<'BARCODE' | 'QR'>().notNull().default('BARCODE'),
  attendeeSchemaVersion: integer('attendee_schema_version').notNull().default(1),
  orderIdExcelAliases: text('order_id_excel_aliases').array().notNull().default(['Order ID', 'OrderID', 'Registration ID', 'Ticket ID']),
  nameExcelAliases: text('name_excel_aliases').array().notNull().default(['Name', 'Applicant Name', 'Name of the Applicant', 'Full Name']),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  uniqueIndex('events_single_active_uq').on(t.status).where(sql`${t.status} = 'ACTIVE'`),
]);

export type EventRow = typeof events.$inferSelect;
