ALTER TABLE "events"
  ADD COLUMN "order_id_config" jsonb NOT NULL DEFAULT '{"preset":"random_alphanumeric","method":"random","length":8,"uppercase":true,"lowercase":false,"numbers":true,"specialCharacters":false,"prefix":"","separator":""}'::jsonb,
  ADD COLUMN "code_format" varchar(10) NOT NULL DEFAULT 'BARCODE',
  ADD COLUMN "attendee_schema_version" integer NOT NULL DEFAULT 1,
  ADD COLUMN "order_id_excel_aliases" text[] NOT NULL DEFAULT ARRAY['Order ID', 'OrderID', 'Registration ID', 'Ticket ID']::text[],
  ADD COLUMN "name_excel_aliases" text[] NOT NULL DEFAULT ARRAY['Name', 'Applicant Name', 'Name of the Applicant', 'Full Name']::text[];
--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_code_format_check" CHECK ("code_format" IN ('BARCODE', 'QR'));
--> statement-breakpoint
CREATE TABLE "attendee_field_definitions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE RESTRICT,
  "field_key" varchar(80) NOT NULL,
  "field_name" varchar(120) NOT NULL,
  "data_type" varchar(20) NOT NULL,
  "is_required" boolean DEFAULT false NOT NULL,
  "excel_aliases" text[] DEFAULT '{}'::text[] NOT NULL,
  "options" jsonb,
  "default_value" jsonb,
  "display_order" integer DEFAULT 0 NOT NULL,
  "is_active" boolean DEFAULT true NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "attendee_fields_data_type_check" CHECK ("data_type" IN ('STRING', 'NUMBER', 'EMAIL', 'DATE', 'BOOLEAN', 'SELECT', 'MULTI_SELECT')),
  CONSTRAINT "attendee_fields_key_check" CHECK ("field_key" ~ '^[a-z][a-z0-9_]{0,79}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "attendee_fields_event_key_uq" ON "attendee_field_definitions" ("event_id", "field_key");
--> statement-breakpoint
CREATE INDEX "attendee_fields_event_active_order_idx" ON "attendee_field_definitions" ("event_id", "is_active", "display_order");
--> statement-breakpoint
CREATE FUNCTION prevent_attendee_field_key_change() RETURNS trigger AS $$
BEGIN
  IF NEW.field_key IS DISTINCT FROM OLD.field_key THEN
    RAISE EXCEPTION 'Attendee field keys are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER attendee_field_key_immutable BEFORE UPDATE ON "attendee_field_definitions"
  FOR EACH ROW EXECUTE FUNCTION prevent_attendee_field_key_change();
--> statement-breakpoint
CREATE TABLE "event_order_ids" (
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE RESTRICT,
  "order_id" varchar(100) NOT NULL,
  "state" varchar(10) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "event_order_ids_state_check" CHECK ("state" IN ('RESERVED', 'ASSIGNED', 'VOID')),
  CONSTRAINT "event_order_ids_pk" PRIMARY KEY ("event_id", "order_id")
);
--> statement-breakpoint
CREATE TABLE "event_id_sequences" (
  "event_id" uuid PRIMARY KEY REFERENCES "events"("id") ON DELETE RESTRICT,
  "next_value" integer DEFAULT 1 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "event_id_sequences_next_value_check" CHECK ("next_value" > 0)
);
--> statement-breakpoint
CREATE TABLE "attendee_imports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE RESTRICT,
  "actor_id" uuid REFERENCES "admin_users"("id") ON DELETE SET NULL,
  "actor_identifier" varchar(255) NOT NULL,
  "file_name" varchar(255) NOT NULL,
  "status" varchar(20) DEFAULT 'PREVIEWED' NOT NULL,
  "total_rows" integer DEFAULT 0 NOT NULL,
  "imported_rows" integer DEFAULT 0 NOT NULL,
  "failed_rows" integer DEFAULT 0 NOT NULL,
  "skipped_rows" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "attendee_imports_event_created_idx" ON "attendee_imports" ("event_id", "created_at");
--> statement-breakpoint
CREATE TABLE "event_audit_logs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE RESTRICT,
  "actor_id" uuid REFERENCES "admin_users"("id") ON DELETE SET NULL,
  "actor_identifier" varchar(255) NOT NULL,
  "action" varchar(80) NOT NULL,
  "entity_type" varchar(80) NOT NULL,
  "entity_id" varchar(100),
  "before" jsonb,
  "after" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "event_audit_logs_event_created_idx" ON "event_audit_logs" ("event_id", "created_at");
--> statement-breakpoint
ALTER TABLE "import_previews"
  ADD COLUMN "event_id" uuid REFERENCES "events"("id") ON DELETE RESTRICT,
  ADD COLUMN "schema_version" integer,
  ADD COLUMN "import_history_id" uuid REFERENCES "attendee_imports"("id") ON DELETE RESTRICT,
  ADD COLUMN "field_mapping" jsonb,
  ADD COLUMN "actor_identifier" varchar(255);
--> statement-breakpoint
DO $$
BEGIN
  IF (EXISTS (SELECT 1 FROM "attendees") OR EXISTS (SELECT 1 FROM "counters"))
     AND NOT EXISTS (SELECT 1 FROM "events") THEN
    INSERT INTO "events" ("event_name", "event_date", "timezone", "status")
    VALUES ('Legacy attendee records', CURRENT_DATE, 'Asia/Kolkata', 'INACTIVE');
  END IF;
END;
$$;
--> statement-breakpoint
ALTER TABLE "attendees"
  ADD COLUMN "event_id" uuid,
  ADD COLUMN "custom_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
  ADD COLUMN "archived_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "counters" ADD COLUMN "event_id" uuid;
--> statement-breakpoint
ALTER TABLE "counter_sessions" ADD COLUMN "event_id" uuid;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "entries_immutable" ON "entries";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "checkin_attempts_immutable" ON "checkin_attempts";
--> statement-breakpoint
ALTER TABLE "attendees" DROP CONSTRAINT "attendees_order_id_unique";
--> statement-breakpoint
CREATE TEMP TABLE "attendee_event_migration_map" (
  "old_attendee_id" uuid NOT NULL,
  "new_attendee_id" uuid NOT NULL,
  "event_id" uuid NOT NULL,
  PRIMARY KEY ("old_attendee_id", "event_id"),
  UNIQUE ("new_attendee_id")
);
--> statement-breakpoint
WITH history AS (
  SELECT "attendee_id", "event_id" FROM "entries"
  UNION
  SELECT "attendee_id", "event_id" FROM "checkin_attempts"
  WHERE "attendee_id" IS NOT NULL AND "event_id" IS NOT NULL
), ranked AS (
  SELECT a."id", h."event_id",
    row_number() OVER (PARTITION BY a."id" ORDER BY h."event_id") AS rn
  FROM "attendees" a
  JOIN history h ON h."attendee_id" = a."id"
)
INSERT INTO "attendee_event_migration_map" ("old_attendee_id", "new_attendee_id", "event_id")
SELECT "id", CASE WHEN rn = 1 THEN "id" ELSE gen_random_uuid() END, "event_id"
FROM ranked;
--> statement-breakpoint
INSERT INTO "attendee_event_migration_map" ("old_attendee_id", "new_attendee_id", "event_id")
SELECT a."id", a."id", e."id"
FROM "attendees" a
CROSS JOIN LATERAL (
  SELECT "id" FROM "events"
  ORDER BY CASE WHEN "status" = 'ACTIVE' THEN 0 ELSE 1 END, "created_at" DESC, "id"
  LIMIT 1
) e
WHERE NOT EXISTS (
  SELECT 1 FROM "attendee_event_migration_map" m WHERE m."old_attendee_id" = a."id"
);
--> statement-breakpoint
INSERT INTO "attendees" (
  "id", "event_id", "order_id", "name", "custom_values", "company", "contact_no",
  "registration_type", "email", "meal_preference", "created_at", "updated_at"
)
SELECT m."new_attendee_id", m."event_id", a."order_id", a."name", '{}'::jsonb,
  a."company", a."contact_no", a."registration_type", a."email", a."meal_preference",
  a."created_at", a."updated_at"
FROM "attendee_event_migration_map" m
JOIN "attendees" a ON a."id" = m."old_attendee_id"
WHERE m."new_attendee_id" <> a."id";
--> statement-breakpoint
UPDATE "attendees" a SET "event_id" = m."event_id"
FROM "attendee_event_migration_map" m
WHERE m."old_attendee_id" = a."id" AND m."new_attendee_id" = a."id";
--> statement-breakpoint
UPDATE "entries" e SET "attendee_id" = m."new_attendee_id"
FROM "attendee_event_migration_map" m
WHERE m."old_attendee_id" = e."attendee_id" AND m."event_id" = e."event_id";
--> statement-breakpoint
UPDATE "checkin_attempts" c SET "attendee_id" = m."new_attendee_id"
FROM "attendee_event_migration_map" m
WHERE m."old_attendee_id" = c."attendee_id"
  AND (m."event_id" = c."event_id" OR (c."event_id" IS NULL AND m."new_attendee_id" = c."attendee_id"));
--> statement-breakpoint
UPDATE "attendees" SET "custom_values" = jsonb_strip_nulls(jsonb_build_object(
  'company', "company",
  'contact_no', "contact_no",
  'registration_type', "registration_type",
  'email', "email",
  'meal_preference', "meal_preference"
));
--> statement-breakpoint
INSERT INTO "attendee_field_definitions"
  ("event_id", "field_key", "field_name", "data_type", "is_required", "excel_aliases", "options", "display_order")
SELECT DISTINCT a."event_id", f."field_key", f."field_name", f."data_type", false, f."excel_aliases", f."options", f."display_order"
FROM "attendees" a
CROSS JOIN (VALUES
  ('company', 'Company', 'STRING', ARRAY['Company']::text[], NULL::jsonb, 1),
  ('contact_no', 'Contact Number', 'STRING', ARRAY['Contact Number', 'Contact No.', 'Phone', 'Phone Number']::text[], NULL::jsonb, 2),
  ('registration_type', 'Registration Type', 'STRING', ARRAY['Registration Type']::text[], NULL::jsonb, 3),
  ('email', 'Email', 'EMAIL', ARRAY['Email', 'Email Address', 'Email Id']::text[], NULL::jsonb, 4),
  ('meal_preference', 'Meal Preference', 'SELECT', ARRAY['Meal Preference']::text[], '["VEG","NON_VEG"]'::jsonb, 5)
) AS f("field_key", "field_name", "data_type", "excel_aliases", "options", "display_order")
ON CONFLICT ("event_id", "field_key") DO NOTHING;
--> statement-breakpoint
INSERT INTO "event_order_ids" ("event_id", "order_id", "state")
SELECT "event_id", "order_id", 'ASSIGNED' FROM "attendees";
--> statement-breakpoint
UPDATE "counters" c SET "event_id" = (
  SELECT "id" FROM "events"
  ORDER BY CASE WHEN "status" = 'ACTIVE' THEN 0 ELSE 1 END, "created_at" DESC, "id"
  LIMIT 1
) WHERE c."event_id" IS NULL;
--> statement-breakpoint
UPDATE "counter_sessions" s SET "event_id" = c."event_id"
FROM "counters" c WHERE c."id" = s."counter_id";
--> statement-breakpoint
DROP TABLE "attendee_event_migration_map";
--> statement-breakpoint
ALTER TABLE "attendees" ALTER COLUMN "event_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "counters" ALTER COLUMN "event_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "counter_sessions" ALTER COLUMN "event_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "attendees" ADD CONSTRAINT "attendees_event_id_events_id_fk"
  FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "counters" ADD CONSTRAINT "counters_event_id_events_id_fk"
  FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "counter_sessions" ADD CONSTRAINT "counter_sessions_event_id_events_id_fk"
  FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE RESTRICT;
--> statement-breakpoint
CREATE UNIQUE INDEX "attendees_event_order_uq" ON "attendees" ("event_id", "order_id");
--> statement-breakpoint
CREATE INDEX "attendees_event_idx" ON "attendees" ("event_id");
--> statement-breakpoint
ALTER TABLE "attendees" ADD CONSTRAINT "attendees_order_registry_fk"
  FOREIGN KEY ("event_id", "order_id") REFERENCES "event_order_ids"("event_id", "order_id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "entries" DROP CONSTRAINT "entries_attendee_id_attendees_id_fk";
--> statement-breakpoint
ALTER TABLE "entries" ADD CONSTRAINT "entries_attendee_id_attendees_id_fk"
  FOREIGN KEY ("attendee_id") REFERENCES "attendees"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "checkin_attempts" DROP CONSTRAINT "checkin_attempts_attendee_id_attendees_id_fk";
--> statement-breakpoint
ALTER TABLE "checkin_attempts" ADD CONSTRAINT "checkin_attempts_attendee_id_attendees_id_fk"
  FOREIGN KEY ("attendee_id") REFERENCES "attendees"("id") ON DELETE RESTRICT;
--> statement-breakpoint
CREATE TRIGGER "entries_immutable" BEFORE UPDATE ON "entries"
  FOR EACH ROW EXECUTE FUNCTION checkmein_block_audit_mutation();
--> statement-breakpoint
CREATE TRIGGER "checkin_attempts_immutable" BEFORE UPDATE ON "checkin_attempts"
  FOR EACH ROW EXECUTE FUNCTION checkmein_block_audit_mutation();
--> statement-breakpoint
INSERT INTO "permissions" ("section", "action", "label", "description") VALUES
  ('attendees', 'configure', 'Manage attendee configuration', 'Change Order ID and code-format settings for an event'),
  ('attendees', 'manage_fields', 'Manage attendee fields', 'Create, update, order and archive event-specific attendee fields'),
  ('attendees', 'generate_ids', 'Generate Order IDs', 'Reserve Order IDs for an event')
ON CONFLICT ("section", "action") DO NOTHING;
--> statement-breakpoint
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id"
FROM "roles" r CROSS JOIN "permissions" p
WHERE r."name" = 'Legacy Full Access'
  AND p."section" = 'attendees'
  AND p."action" IN ('configure', 'manage_fields', 'generate_ids')
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
