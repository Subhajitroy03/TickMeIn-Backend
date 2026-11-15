import { pgTable, uuid, varchar, timestamp, jsonb, integer, bigint, primaryKey } from 'drizzle-orm/pg-core';

/** Persisted Excel import previews (serverless instances share no memory). */
export const importPreviews = pgTable('import_previews', {
  id: uuid('id').primaryKey().defaultRandom(),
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

/** Fixed-window shared rate limiter state. */
export const rateLimits = pgTable(
  'rate_limits',
  {
    key: varchar('key', { length: 255 }).notNull(),
    windowStart: bigint('window_start', { mode: 'number' }).notNull(),
    hits: integer('hits').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.key, t.windowStart] })],
);
