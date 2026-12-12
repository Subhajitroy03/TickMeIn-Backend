ALTER TABLE "email_campaign_recipients"
  ADD COLUMN "failure_type" varchar(20),
  ADD COLUMN "retryable" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE TABLE "email_quota_reservations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "quota_id" uuid NOT NULL REFERENCES "email_daily_quotas"("id") ON DELETE CASCADE,
  "sender_scope" varchar(255) NOT NULL,
  "quota_date" date NOT NULL,
  "kind" varchar(16) DEFAULT 'CAMPAIGN' NOT NULL,
  "campaign_id" uuid REFERENCES "email_campaigns"("id") ON DELETE CASCADE,
  "recipient_id" uuid REFERENCES "email_campaign_recipients"("id") ON DELETE CASCADE,
  "status" varchar(16) DEFAULT 'RESERVED' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "email_quota_reservations_quota_status_idx"
  ON "email_quota_reservations" ("quota_id", "status", "expires_at");
--> statement-breakpoint
CREATE INDEX "email_quota_reservations_recipient_idx"
  ON "email_quota_reservations" ("recipient_id", "status");
--> statement-breakpoint
CREATE UNIQUE INDEX "email_quota_reservations_recipient_active_uq"
  ON "email_quota_reservations" ("recipient_id")
  WHERE "recipient_id" IS NOT NULL AND "status" IN ('RESERVED', 'ACCEPTED', 'UNKNOWN');
