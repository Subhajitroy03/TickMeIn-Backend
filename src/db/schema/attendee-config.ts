import { boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { events } from './events';

export const attendeeFieldDataTypes = ['STRING', 'NUMBER', 'EMAIL', 'DATE', 'BOOLEAN', 'SELECT', 'MULTI_SELECT'] as const;
export type AttendeeFieldDataType = typeof attendeeFieldDataTypes[number];

export const attendeeFieldDefinitions = pgTable('attendee_field_definitions', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  fieldKey: varchar('field_key', { length: 80 }).notNull(),
  fieldName: varchar('field_name', { length: 120 }).notNull(),
  dataType: varchar('data_type', { length: 20 }).$type<AttendeeFieldDataType>().notNull(),
  isRequired: boolean('is_required').notNull().default(false),
  excelAliases: text('excel_aliases').array().notNull().default([]),
  options: jsonb('options').$type<string[]>(),
  defaultValue: jsonb('default_value'),
  displayOrder: integer('display_order').notNull().default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  uniqueIndex('attendee_fields_event_key_uq').on(t.eventId, t.fieldKey),
  index('attendee_fields_event_active_order_idx').on(t.eventId, t.isActive, t.displayOrder),
]);
export type AttendeeFieldDefinition = typeof attendeeFieldDefinitions.$inferSelect;

export const eventOrderIds = pgTable('event_order_ids', {
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  orderId: varchar('order_id', { length: 100 }).notNull(),
  state: varchar('state', { length: 10 }).$type<'RESERVED' | 'ASSIGNED' | 'VOID'>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.eventId, t.orderId], name: 'event_order_ids_pk' }),
]);

export const eventIdSequences = pgTable('event_id_sequences', {
  eventId: uuid('event_id').primaryKey().references(() => events.id, { onDelete: 'restrict' }),
  nextValue: integer('next_value').notNull().default(1),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
