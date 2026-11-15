import { pgTable, uuid, varchar, timestamp } from 'drizzle-orm/pg-core';

// NOTE: no barcode column (the barcode IS the order_id) and no attendance-status column, by design.
export const attendees = pgTable('attendees', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: varchar('order_id', { length: 100 }).notNull().unique(),
  name: varchar('name', { length: 255 }).notNull(),
  company: varchar('company', { length: 255 }),
  contactNo: varchar('contact_no', { length: 50 }),
  registrationType: varchar('registration_type', { length: 100 }),
  email: varchar('email', { length: 255 }),
  mealPreference: varchar('meal_preference', { length: 20 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export type Attendee = typeof attendees.$inferSelect;
