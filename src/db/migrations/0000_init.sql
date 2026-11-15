CREATE TYPE "public"."event_day" AS ENUM('DAY_1', 'DAY_2');--> statement-breakpoint
CREATE TYPE "public"."event_status" AS ENUM('ACTIVE', 'INACTIVE');--> statement-breakpoint
CREATE TYPE "public"."live_status" AS ENUM('ACTIVE', 'INACTIVE');--> statement-breakpoint
CREATE TYPE "public"."session_status" AS ENUM('ACTIVE', 'LOGGED_OUT', 'EXPIRED');--> statement-breakpoint
CREATE TABLE "attendees" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" varchar(100) NOT NULL,
	"name" varchar(255) NOT NULL,
	"company" varchar(255),
	"contact_no" varchar(50),
	"registration_type" varchar(100),
	"email" varchar(255),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendees_order_id_unique" UNIQUE("order_id")
);
--> statement-breakpoint
CREATE TABLE "counters" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"counter_id" varchar(50) NOT NULL,
	"device_id" varchar(100) NOT NULL,
	"login_id" varchar(100) NOT NULL,
	"password_hash" varchar(100) NOT NULL,
	"assigned_operator" varchar(150) NOT NULL,
	"is_enabled" boolean DEFAULT true NOT NULL,
	"live_status" "live_status" DEFAULT 'INACTIVE' NOT NULL,
	"assigned_event_days" "event_day"[] DEFAULT ARRAY['DAY_1','DAY_2']::event_day[] NOT NULL,
	"allow_multiple_sessions" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "counters_counter_id_unique" UNIQUE("counter_id"),
	CONSTRAINT "counters_device_id_unique" UNIQUE("device_id"),
	CONSTRAINT "counters_login_id_unique" UNIQUE("login_id")
);
--> statement-breakpoint
CREATE TABLE "counter_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"counter_id" uuid NOT NULL,
	"token_jti" varchar(64) NOT NULL,
	"device_id_snapshot" varchar(100) NOT NULL,
	"operator_name_snapshot" varchar(150) NOT NULL,
	"login_ip" varchar(64),
	"login_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_activity_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"logout_at" timestamp with time zone,
	"status" "session_status" DEFAULT 'ACTIVE' NOT NULL,
	"end_reason" varchar(50),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "counter_sessions_token_jti_unique" UNIQUE("token_jti")
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_name" varchar(200) NOT NULL,
	"day_1_date" date NOT NULL,
	"day_2_date" date NOT NULL,
	"timezone" varchar(64) DEFAULT 'Asia/Kolkata' NOT NULL,
	"status" "event_status" DEFAULT 'INACTIVE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attendee_id" uuid NOT NULL,
	"counter_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"event_day" "event_day" NOT NULL,
	"order_id_snapshot" varchar(100) NOT NULL,
	"attendee_name_snapshot" varchar(255) NOT NULL,
	"operator_name_snapshot" varchar(150) NOT NULL,
	"device_id_snapshot" varchar(100) NOT NULL,
	"counter_identifier_snapshot" varchar(50) NOT NULL,
	"idempotency_key" varchar(128) NOT NULL,
	"scanned_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "checkin_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"submitted_order_id" varchar(255),
	"attendee_id" uuid,
	"event_id" uuid,
	"counter_id" uuid,
	"session_id" uuid,
	"operator_name_snapshot" varchar(150),
	"device_id_snapshot" varchar(100),
	"counter_identifier_snapshot" varchar(50),
	"event_day" "event_day",
	"event_status_at_attempt" varchar(20),
	"status" varchar(50) NOT NULL,
	"rejection_reason" varchar(255),
	"idempotency_key" varchar(128),
	"attempted_at" timestamp with time zone NOT NULL,
	"entry_id" uuid
);
--> statement-breakpoint
CREATE TABLE "import_previews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"file_name" varchar(255) NOT NULL,
	"file_hash" varchar(64) NOT NULL,
	"status" varchar(20) DEFAULT 'PENDING' NOT NULL,
	"valid_rows" jsonb NOT NULL,
	"summary" jsonb NOT NULL,
	"result" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"key" varchar(255) NOT NULL,
	"window_start" bigint NOT NULL,
	"hits" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rate_limits_key_window_start_pk" PRIMARY KEY("key","window_start")
);
--> statement-breakpoint
ALTER TABLE "counter_sessions" ADD CONSTRAINT "counter_sessions_counter_id_counters_id_fk" FOREIGN KEY ("counter_id") REFERENCES "public"."counters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_attendee_id_attendees_id_fk" FOREIGN KEY ("attendee_id") REFERENCES "public"."attendees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_counter_id_counters_id_fk" FOREIGN KEY ("counter_id") REFERENCES "public"."counters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_session_id_counter_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."counter_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_attempts" ADD CONSTRAINT "checkin_attempts_attendee_id_attendees_id_fk" FOREIGN KEY ("attendee_id") REFERENCES "public"."attendees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_attempts" ADD CONSTRAINT "checkin_attempts_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_attempts" ADD CONSTRAINT "checkin_attempts_counter_id_counters_id_fk" FOREIGN KEY ("counter_id") REFERENCES "public"."counters"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_attempts" ADD CONSTRAINT "checkin_attempts_session_id_counter_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."counter_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checkin_attempts" ADD CONSTRAINT "checkin_attempts_entry_id_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."entries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "counter_sessions_counter_status_idx" ON "counter_sessions" USING btree ("counter_id","status");--> statement-breakpoint
CREATE INDEX "counter_sessions_expires_idx" ON "counter_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "counter_sessions_login_at_idx" ON "counter_sessions" USING btree ("login_at");--> statement-breakpoint
CREATE UNIQUE INDEX "entries_counter_idempotency_uq" ON "entries" USING btree ("counter_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "entries_attendee_scanned_idx" ON "entries" USING btree ("attendee_id","scanned_at");--> statement-breakpoint
CREATE INDEX "entries_counter_scanned_idx" ON "entries" USING btree ("counter_id","scanned_at");--> statement-breakpoint
CREATE INDEX "entries_event_day_idx" ON "entries" USING btree ("event_day");--> statement-breakpoint
CREATE INDEX "entries_scanned_at_idx" ON "entries" USING btree ("scanned_at");--> statement-breakpoint
CREATE INDEX "entries_operator_idx" ON "entries" USING btree ("operator_name_snapshot");--> statement-breakpoint
CREATE UNIQUE INDEX "attempts_counter_idempotency_uq" ON "checkin_attempts" USING btree ("counter_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "attempts_attempted_at_idx" ON "checkin_attempts" USING btree ("attempted_at");--> statement-breakpoint
CREATE INDEX "attempts_status_idx" ON "checkin_attempts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "attempts_order_idx" ON "checkin_attempts" USING btree ("submitted_order_id");--> statement-breakpoint
CREATE INDEX "attempts_counter_idx" ON "checkin_attempts" USING btree ("counter_id","attempted_at");--> statement-breakpoint
CREATE INDEX "attempts_attendee_idx" ON "checkin_attempts" USING btree ("attendee_id");