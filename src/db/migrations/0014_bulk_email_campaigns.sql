CREATE TABLE "email_campaigns" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE RESTRICT,
  "name" varchar(160) NOT NULL,
  "subject" varchar(255) NOT NULL,
  "html_body" text NOT NULL,
  "text_body" text NOT NULL,
  "code_format" varchar(10) DEFAULT 'QR' NOT NULL,
  "status" varchar(24) DEFAULT 'READY' NOT NULL,
  "audience_filter" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "eligibility_summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "total_recipients" integer DEFAULT 0 NOT NULL,
  "total_accepted" integer DEFAULT 0 NOT NULL,
  "total_failed" integer DEFAULT 0 NOT NULL,
  "total_skipped" integer DEFAULT 0 NOT NULL,
  "total_unknown" integer DEFAULT 0 NOT NULL,
  "total_pending" integer DEFAULT 0 NOT NULL,
  "daily_limit" integer DEFAULT 500 NOT NULL,
  "rate_limit_per_minute" integer DEFAULT 60 NOT NULL,
  "timezone" varchar(64) DEFAULT 'Asia/Kolkata' NOT NULL,
  "pause_reason" text,
  "created_by_actor_id" uuid REFERENCES "admin_users"("id") ON DELETE SET NULL,
  "created_by" varchar(255) NOT NULL,
  "processing_lock_id" varchar(100),
  "processing_lock_expires_at" timestamp with time zone,
  "started_at" timestamp with time zone,
  "paused_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "last_processed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "email_campaigns_event_created_idx" ON "email_campaigns" ("event_id", "created_at");
--> statement-breakpoint
CREATE INDEX "email_campaigns_status_idx" ON "email_campaigns" ("status");
--> statement-breakpoint
CREATE TABLE "email_campaign_recipients" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL REFERENCES "email_campaigns"("id") ON DELETE CASCADE,
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE RESTRICT,
  "attendee_id" uuid NOT NULL REFERENCES "attendees"("id") ON DELETE RESTRICT,
  "recipient_email" varchar(255),
  "recipient_name" varchar(255) NOT NULL,
  "order_id_snapshot" varchar(100) NOT NULL,
  "scan_id_snapshot" varchar(10) NOT NULL,
  "custom_values_snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" varchar(16) DEFAULT 'PENDING' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_attempt_at" timestamp with time zone,
  "next_attempt_at" timestamp with time zone,
  "sent_at" timestamp with time zone,
  "locked_at" timestamp with time zone,
  "locked_by" varchar(100),
  "lease_expires_at" timestamp with time zone,
  "provider_message_id" varchar(255),
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "email_recipients_campaign_attendee_uq" ON "email_campaign_recipients" ("campaign_id", "attendee_id");
--> statement-breakpoint
CREATE INDEX "email_recipients_campaign_claim_idx" ON "email_campaign_recipients" ("campaign_id", "status", "next_attempt_at");
--> statement-breakpoint
CREATE INDEX "email_recipients_campaign_lease_idx" ON "email_campaign_recipients" ("campaign_id", "status", "lease_expires_at");
--> statement-breakpoint
CREATE TABLE "email_daily_quotas" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "sender_scope" varchar(255) NOT NULL,
  "quota_date" date NOT NULL,
  "timezone" varchar(64) DEFAULT 'Asia/Kolkata' NOT NULL,
  "accepted_count" integer DEFAULT 0 NOT NULL,
  "reserved_count" integer DEFAULT 0 NOT NULL,
  "unknown_count" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "email_daily_quotas_scope_date_uq" ON "email_daily_quotas" ("sender_scope", "quota_date");
--> statement-breakpoint
CREATE TABLE "email_rate_limit_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "sender_scope" varchar(255) NOT NULL,
  "attempted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "email_rate_limit_scope_time_idx" ON "email_rate_limit_events" ("sender_scope", "attempted_at");
--> statement-breakpoint
INSERT INTO "permissions" ("section", "action", "label", "description")
VALUES ('attendees', 'mail', 'Send attendee emails', 'Create, manage, and send bulk email campaigns to attendees')
ON CONFLICT ("section", "action") DO NOTHING;
--> statement-breakpoint
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT existing_grants."role_id", mail_permission."id"
FROM "role_permissions" AS existing_grants
JOIN "permissions" AS configure_permission
  ON configure_permission."id" = existing_grants."permission_id"
 AND configure_permission."section" = 'attendees'
 AND configure_permission."action" = 'configure'
CROSS JOIN "permissions" AS mail_permission
WHERE mail_permission."section" = 'attendees'
  AND mail_permission."action" = 'mail'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r CROSS JOIN "permissions" p
WHERE r."name" = 'Legacy Full Access'
  AND p."section" = 'attendees'
  AND p."action" = 'mail'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
