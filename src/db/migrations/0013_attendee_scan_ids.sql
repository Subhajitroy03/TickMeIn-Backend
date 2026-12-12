ALTER TABLE "attendees" ADD COLUMN "scan_id" varchar(10);
--> statement-breakpoint
CREATE TEMP TABLE "attendee_scan_id_migration_registry" (
  "scan_id" varchar(10) PRIMARY KEY
);
--> statement-breakpoint
DO $$
DECLARE
  attendee_row RECORD;
  candidate varchar(10);
  entropy bytea;
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  character_index integer;
BEGIN
  FOR attendee_row IN SELECT "id" FROM "attendees" WHERE "scan_id" IS NULL ORDER BY "id" LOOP
    LOOP
      entropy := uuid_send(gen_random_uuid());
      candidate := '';
      FOR character_index IN 0..9 LOOP
        candidate := candidate || substr(alphabet, get_byte(entropy, character_index) % 32 + 1, 1);
      END LOOP;
      INSERT INTO "attendee_scan_id_migration_registry" ("scan_id") VALUES (candidate)
      ON CONFLICT DO NOTHING;
      EXIT WHEN FOUND;
    END LOOP;
    UPDATE "attendees" SET "scan_id" = candidate WHERE "id" = attendee_row."id";
  END LOOP;
END;
$$;
--> statement-breakpoint
DROP TABLE "attendee_scan_id_migration_registry";
--> statement-breakpoint
ALTER TABLE "attendees" ALTER COLUMN "scan_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "attendees" ADD CONSTRAINT "attendees_scan_id_format_check"
  CHECK ("scan_id" ~ '^[A-HJ-NP-Z2-9]{10}$');
--> statement-breakpoint
CREATE UNIQUE INDEX "attendees_scan_id_uq" ON "attendees" ("scan_id");
--> statement-breakpoint
CREATE FUNCTION prevent_attendee_scan_id_change() RETURNS trigger AS $$
BEGIN
  IF NEW."scan_id" IS DISTINCT FROM OLD."scan_id" THEN
    RAISE EXCEPTION 'Attendee Scan IDs are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "attendee_scan_id_immutable"
  BEFORE UPDATE ON "attendees"
  FOR EACH ROW EXECUTE FUNCTION prevent_attendee_scan_id_change();
--> statement-breakpoint
ALTER TABLE "checkin_attempts" ADD COLUMN "submitted_scan_id" varchar(255);
--> statement-breakpoint
CREATE INDEX "attempts_scan_idx" ON "checkin_attempts" ("submitted_scan_id");
