import { check, foreignKey, index, jsonb, pgTable, uniqueIndex, uuid, varchar, timestamp } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { events } from './events';
import { eventOrderIds } from './attendee-config';

// The backend stores identifiers, not barcode/QR image data; both code formats encode scan_id.
export const attendees = pgTable('attendees', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  orderId: varchar('order_id', { length: 100 }).notNull(),
  scanId: varchar('scan_id', { length: 10 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  customValues: jsonb('custom_values').$type<Record<string, unknown>>().notNull().default({}),
  archivedAt: timestamp('archived_at', { withTimezone: true }),
  company: varchar('company', { length: 255 }),
  contactNo: varchar('contact_no', { length: 50 }),
  registrationType: varchar('registration_type', { length: 100 }),
  email: varchar('email', { length: 255 }),
  mealPreference: varchar('meal_preference', { length: 20 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  uniqueIndex('attendees_event_order_uq').on(t.eventId, t.orderId),
  uniqueIndex('attendees_scan_id_uq').on(t.scanId),
  check('attendees_scan_id_format_check', sql`${t.scanId} ~ '^[A-HJ-NP-Z2-9]{10}$'`),
  index('attendees_event_idx').on(t.eventId),
  foreignKey({
    name: 'attendees_order_registry_fk',
    columns: [t.eventId, t.orderId],
    foreignColumns: [eventOrderIds.eventId, eventOrderIds.orderId],
  }),
]);

export type Attendee = typeof attendees.$inferSelect;
