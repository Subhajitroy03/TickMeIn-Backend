import { pgTable, uuid, varchar, timestamp, jsonb, integer, text } from 'drizzle-orm/pg-core';
import { events } from './events';
import { adminUsers } from './admin-users';

export const attendeeImports = pgTable('attendee_imports', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  actorId: uuid('actor_id').references(() => adminUsers.id, { onDelete: 'set null' }),
  actorIdentifier: varchar('actor_identifier', { length: 255 }).notNull(),
  fileName: varchar('file_name', { length: 255 }).notNull(),
  status: varchar('status', { length: 20 }).notNull().default('PREVIEWED'),
  totalRows: integer('total_rows').notNull().default(0),
  importedRows: integer('imported_rows').notNull().default(0),
  failedRows: integer('failed_rows').notNull().default(0),
  skippedRows: integer('skipped_rows').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
});

export const eventAuditLogs = pgTable('event_audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  actorId: uuid('actor_id').references(() => adminUsers.id, { onDelete: 'set null' }),
  actorIdentifier: varchar('actor_identifier', { length: 255 }).notNull(),
  action: varchar('action', { length: 80 }).notNull(),
  entityType: varchar('entity_type', { length: 80 }).notNull(),
  entityId: varchar('entity_id', { length: 100 }),
  before: jsonb('before'),
  after: jsonb('after'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Persisted Excel import previews (serverless instances share no memory). */
export const importPreviews = pgTable('import_previews', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').references(() => events.id, { onDelete: 'restrict' }),
  schemaVersion: integer('schema_version'),
  importHistoryId: uuid('import_history_id').references(() => attendeeImports.id, { onDelete: 'restrict' }),
  fieldMapping: jsonb('field_mapping').$type<Record<string, string>>(),
  actorIdentifier: varchar('actor_identifier', { length: 255 }),
  fileName: varchar('file_name', { length: 255 }).notNull(),
  fileHash: varchar('file_hash', { length: 64 }).notNull(),
  /** PENDING | CONFIRMED */
  status: varchar('status', { length: 20 }).notNull().default('PENDING'),
  validRows: jsonb('valid_rows').notNull(),
  summary: jsonb('summary').notNull(),
  result: jsonb('result'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
});
