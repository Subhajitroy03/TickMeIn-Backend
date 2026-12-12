import {
  boolean, date, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid, varchar,
} from 'drizzle-orm/pg-core';
import { adminUsers } from './admin-users';
import { attendees } from './attendees';
import { events } from './events';

export const emailCampaignStatuses = [
  'DRAFT',
  'READY',
  'SENDING',
  'PAUSED',
  'PAUSED_DAILY_LIMIT',
  'COMPLETED',
  'CANCELLED',
  'FAILED',
] as const;
export type EmailCampaignStatus = typeof emailCampaignStatuses[number];

export const emailRecipientStatuses = [
  'PENDING',
  'PROCESSING',
  'SENT',
  'FAILED',
  'SKIPPED',
  'UNKNOWN',
] as const;
export type EmailRecipientStatus = typeof emailRecipientStatuses[number];

export const emailFailureTypes = [
  'TEMPORARY',
  'PERMANENT',
  'AUTHENTICATION',
  'UNKNOWN',
] as const;
export type EmailFailureType = typeof emailFailureTypes[number];

export const emailQuotaReservationKinds = ['CAMPAIGN', 'TEST'] as const;
export type EmailQuotaReservationKind = typeof emailQuotaReservationKinds[number];

export const emailQuotaReservationStatuses = ['RESERVED', 'ACCEPTED', 'RELEASED', 'UNKNOWN'] as const;
export type EmailQuotaReservationStatus = typeof emailQuotaReservationStatuses[number];

export const emailCampaigns = pgTable('email_campaigns', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  name: varchar('name', { length: 160 }).notNull(),
  subject: varchar('subject', { length: 255 }).notNull(),
  htmlBody: text('html_body').notNull(),
  textBody: text('text_body').notNull(),
  codeFormat: varchar('code_format', { length: 10 }).$type<'BARCODE' | 'QR'>().notNull().default('QR'),
  status: varchar('status', { length: 24 }).$type<EmailCampaignStatus>().notNull().default('READY'),
  audienceFilter: jsonb('audience_filter').$type<Record<string, unknown>>().notNull().default({}),
  eligibilitySummary: jsonb('eligibility_summary').$type<Record<string, unknown>>().notNull().default({}),
  totalRecipients: integer('total_recipients').notNull().default(0),
  totalAccepted: integer('total_accepted').notNull().default(0),
  totalFailed: integer('total_failed').notNull().default(0),
  totalSkipped: integer('total_skipped').notNull().default(0),
  totalUnknown: integer('total_unknown').notNull().default(0),
  totalPending: integer('total_pending').notNull().default(0),
  dailyLimit: integer('daily_limit').notNull().default(500),
  rateLimitPerMinute: integer('rate_limit_per_minute').notNull().default(60),
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Kolkata'),
  pauseReason: text('pause_reason'),
  createdByActorId: uuid('created_by_actor_id').references(() => adminUsers.id, { onDelete: 'set null' }),
  createdBy: varchar('created_by', { length: 255 }).notNull(),
  processingLockId: varchar('processing_lock_id', { length: 100 }),
  processingLockExpiresAt: timestamp('processing_lock_expires_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  pausedAt: timestamp('paused_at', { withTimezone: true }),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  lastProcessedAt: timestamp('last_processed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  index('email_campaigns_event_created_idx').on(t.eventId, t.createdAt),
  index('email_campaigns_status_idx').on(t.status),
]);

export const emailCampaignRecipients = pgTable('email_campaign_recipients', {
  id: uuid('id').primaryKey().defaultRandom(),
  campaignId: uuid('campaign_id').notNull().references(() => emailCampaigns.id, { onDelete: 'cascade' }),
  eventId: uuid('event_id').notNull().references(() => events.id, { onDelete: 'restrict' }),
  attendeeId: uuid('attendee_id').notNull().references(() => attendees.id, { onDelete: 'restrict' }),
  recipientEmail: varchar('recipient_email', { length: 255 }),
  recipientName: varchar('recipient_name', { length: 255 }).notNull(),
  orderIdSnapshot: varchar('order_id_snapshot', { length: 100 }).notNull(),
  scanIdSnapshot: varchar('scan_id_snapshot', { length: 10 }).notNull(),
  customValuesSnapshot: jsonb('custom_values_snapshot').$type<Record<string, unknown>>().notNull().default({}),
  status: varchar('status', { length: 16 }).$type<EmailRecipientStatus>().notNull().default('PENDING'),
  attempts: integer('attempts').notNull().default(0),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  lockedAt: timestamp('locked_at', { withTimezone: true }),
  lockedBy: varchar('locked_by', { length: 100 }),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  providerMessageId: varchar('provider_message_id', { length: 255 }),
  failureType: varchar('failure_type', { length: 20 }).$type<EmailFailureType>(),
  retryable: boolean('retryable').notNull().default(false),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  uniqueIndex('email_recipients_campaign_attendee_uq').on(t.campaignId, t.attendeeId),
  index('email_recipients_campaign_claim_idx').on(t.campaignId, t.status, t.nextAttemptAt),
  index('email_recipients_campaign_lease_idx').on(t.campaignId, t.status, t.leaseExpiresAt),
]);

export const emailDailyQuotas = pgTable('email_daily_quotas', {
  id: uuid('id').primaryKey().defaultRandom(),
  senderScope: varchar('sender_scope', { length: 255 }).notNull(),
  quotaDate: date('quota_date', { mode: 'string' }).notNull(),
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Kolkata'),
  acceptedCount: integer('accepted_count').notNull().default(0),
  reservedCount: integer('reserved_count').notNull().default(0),
  unknownCount: integer('unknown_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  uniqueIndex('email_daily_quotas_scope_date_uq').on(t.senderScope, t.quotaDate),
]);

export const emailQuotaReservations = pgTable('email_quota_reservations', {
  id: uuid('id').primaryKey().defaultRandom(),
  quotaId: uuid('quota_id').notNull().references(() => emailDailyQuotas.id, { onDelete: 'cascade' }),
  senderScope: varchar('sender_scope', { length: 255 }).notNull(),
  quotaDate: date('quota_date', { mode: 'string' }).notNull(),
  kind: varchar('kind', { length: 16 }).$type<EmailQuotaReservationKind>().notNull().default('CAMPAIGN'),
  campaignId: uuid('campaign_id').references(() => emailCampaigns.id, { onDelete: 'cascade' }),
  recipientId: uuid('recipient_id').references(() => emailCampaignRecipients.id, { onDelete: 'cascade' }),
  status: varchar('status', { length: 16 }).$type<EmailQuotaReservationStatus>().notNull().default('RESERVED'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (t) => [
  index('email_quota_reservations_quota_status_idx').on(t.quotaId, t.status, t.expiresAt),
  index('email_quota_reservations_recipient_idx').on(t.recipientId, t.status),
]);

export const emailRateLimitEvents = pgTable('email_rate_limit_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  senderScope: varchar('sender_scope', { length: 255 }).notNull(),
  attemptedAt: timestamp('attempted_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index('email_rate_limit_scope_time_idx').on(t.senderScope, t.attemptedAt),
]);

export type EmailCampaign = typeof emailCampaigns.$inferSelect;
export type EmailCampaignRecipient = typeof emailCampaignRecipients.$inferSelect;
export type EmailDailyQuota = typeof emailDailyQuotas.$inferSelect;
export type EmailQuotaReservation = typeof emailQuotaReservations.$inferSelect;
export type EmailRateLimitEvent = typeof emailRateLimitEvents.$inferSelect;

// Keep boolean imported/used cleanly if extended later
export const _mailSchemaSentinel: boolean = true;
