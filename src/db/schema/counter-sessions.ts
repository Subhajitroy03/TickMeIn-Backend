import { pgTable, uuid, varchar, timestamp, index } from 'drizzle-orm/pg-core';
import { counters } from './counters';
import { events } from './events';
import { sessionStatusEnum } from './enums';

export const counterSessions = pgTable(
  'counter_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    counterId: uuid('counter_id').notNull().references(() => counters.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
    /** JWT id of the issued token. Only the jti is stored, never the token itself. */
    tokenJti: varchar('token_jti', { length: 64 }).notNull().unique(),
    deviceIdSnapshot: varchar('device_id_snapshot', { length: 100 }).notNull(),
    operatorNameSnapshot: varchar('operator_name_snapshot', { length: 150 }).notNull(),
    loginIp: varchar('login_ip', { length: 64 }),
    loginAt: timestamp('login_at', { withTimezone: true }).notNull().defaultNow(),
    lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    logoutAt: timestamp('logout_at', { withTimezone: true }),
    status: sessionStatusEnum('status').notNull().default('ACTIVE'),
    /** USER_LOGOUT | COUNTER_DISABLED | PASSWORD_RESET | SUPERSEDED | EXPIRED */
    endReason: varchar('end_reason', { length: 50 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('counter_sessions_counter_status_idx').on(t.counterId, t.status),
    index('counter_sessions_expires_idx').on(t.expiresAt),
    index('counter_sessions_login_at_idx').on(t.loginAt),
  ],
);

export type CounterSession = typeof counterSessions.$inferSelect;
