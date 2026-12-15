ALTER TABLE "email_campaigns"
  ADD COLUMN "dispatch_generation" integer DEFAULT 1 NOT NULL,
  ADD COLUMN "inngest_run_id" varchar(128),
  ADD COLUMN "cancelled_at" timestamp with time zone,
  ADD COLUMN "failed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "email_campaign_recipients"
  ADD COLUMN "smtp_submitted_at" timestamp with time zone,
  ADD COLUMN "processing_step_id" varchar(128),
  ADD COLUMN "resolved_at" timestamp with time zone,
  ADD COLUMN "resolved_by" varchar(255),
  ADD COLUMN "resolution_note" text;
--> statement-breakpoint
CREATE TABLE "email_send_attempts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "campaign_id" uuid NOT NULL REFERENCES "email_campaigns"("id") ON DELETE CASCADE,
  "recipient_id" uuid NOT NULL REFERENCES "email_campaign_recipients"("id") ON DELETE CASCADE,
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE RESTRICT,
  "attempt_number" integer NOT NULL,
  "worker_id" varchar(100) NOT NULL,
  "inngest_run_id" varchar(128),
  "quota_reservation_id" uuid REFERENCES "email_quota_reservations"("id") ON DELETE SET NULL,
  "outcome" varchar(32) NOT NULL,
  "failure_type" varchar(20),
  "retryable" boolean DEFAULT false NOT NULL,
  "smtp_response_code" integer,
  "provider_message_id" varchar(255),
  "error_message" text,
  "duration_ms" integer,
  "started_at" timestamp with time zone NOT NULL,
  "finished_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "email_send_attempts_recipient_idx"
  ON "email_send_attempts" ("recipient_id", "created_at");
--> statement-breakpoint
CREATE INDEX "email_send_attempts_campaign_idx"
  ON "email_send_attempts" ("campaign_id", "created_at");
--> statement-breakpoint
CREATE TABLE "outbox_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "aggregate_type" varchar(64) NOT NULL,
  "aggregate_id" uuid NOT NULL,
  "event_name" varchar(120) NOT NULL,
  "event_version" varchar(16) DEFAULT 'v1' NOT NULL,
  "idempotency_key" varchar(255) NOT NULL,
  "payload" jsonb NOT NULL,
  "status" varchar(24) DEFAULT 'PENDING' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "max_attempts" integer DEFAULT 10 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "locked_at" timestamp with time zone,
  "locked_by" varchar(100),
  "published_at" timestamp with time zone,
  "inngest_event_ids" jsonb,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_events_idempotency_key_uq"
  ON "outbox_events" ("idempotency_key");
--> statement-breakpoint
CREATE INDEX "outbox_events_dispatch_idx"
  ON "outbox_events" ("status", "next_attempt_at", "created_at");
--> statement-breakpoint
CREATE INDEX "outbox_events_aggregate_idx"
  ON "outbox_events" ("aggregate_type", "aggregate_id", "created_at");
