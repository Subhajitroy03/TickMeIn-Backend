ALTER TABLE "events" ADD COLUMN "event_date" date;--> statement-breakpoint
UPDATE "events" SET "event_date" = "day_1_date";--> statement-breakpoint
ALTER TABLE "events" ALTER COLUMN "event_date" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "events" DROP COLUMN "day_1_date";--> statement-breakpoint
ALTER TABLE "events" DROP COLUMN "day_2_date";--> statement-breakpoint
ALTER TABLE "counters" DROP COLUMN "assigned_event_days";--> statement-breakpoint
ALTER TABLE "entries" DROP COLUMN "event_day";--> statement-breakpoint
ALTER TABLE "checkin_attempts" DROP COLUMN "event_day";--> statement-breakpoint
DROP TYPE "event_day";--> statement-breakpoint
DROP TRIGGER IF EXISTS checkin_attempts_immutable ON checkin_attempts;--> statement-breakpoint
DROP TRIGGER IF EXISTS entries_immutable ON entries;--> statement-breakpoint
CREATE OR REPLACE FUNCTION checkmein_block_audit_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE'
    AND TG_TABLE_NAME = 'checkin_attempts'
    AND (
      (OLD.status <> 'NOT_PERMITTED' AND NEW.status = 'NOT_PERMITTED')
      OR (OLD.status = 'NOT_PERMITTED' AND NEW.status = 'ACCEPTED')
    )
    AND OLD.id IS NOT DISTINCT FROM NEW.id
    AND OLD.submitted_order_id IS NOT DISTINCT FROM NEW.submitted_order_id
    AND OLD.attendee_id IS NOT DISTINCT FROM NEW.attendee_id
    AND OLD.event_id IS NOT DISTINCT FROM NEW.event_id
    AND OLD.counter_id IS NOT DISTINCT FROM NEW.counter_id
    AND OLD.session_id IS NOT DISTINCT FROM NEW.session_id
    AND OLD.operator_name_snapshot IS NOT DISTINCT FROM NEW.operator_name_snapshot
    AND OLD.device_id_snapshot IS NOT DISTINCT FROM NEW.device_id_snapshot
    AND OLD.counter_identifier_snapshot IS NOT DISTINCT FROM NEW.counter_identifier_snapshot
    AND OLD.event_status_at_attempt IS NOT DISTINCT FROM NEW.event_status_at_attempt
    AND OLD.idempotency_key IS NOT DISTINCT FROM NEW.idempotency_key
    AND OLD.attempted_at IS NOT DISTINCT FROM NEW.attempted_at
    AND OLD.entry_id IS NOT DISTINCT FROM NEW.entry_id
  THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Audit records are immutable (% on %)', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER checkin_attempts_immutable BEFORE UPDATE ON checkin_attempts
  FOR EACH ROW EXECUTE FUNCTION checkmein_block_audit_mutation();--> statement-breakpoint
CREATE TRIGGER entries_immutable BEFORE UPDATE ON entries
  FOR EACH ROW EXECUTE FUNCTION checkmein_block_audit_mutation();--> statement-breakpoint
DROP FUNCTION kratu_block_audit_mutation();--> statement-breakpoint
WITH active_event AS (
  SELECT "id" FROM "events" WHERE "status" = 'ACTIVE' ORDER BY "created_at" DESC, "id" LIMIT 1
)
UPDATE "events" SET "status" = 'INACTIVE'
WHERE "status" = 'ACTIVE' AND "id" NOT IN (SELECT "id" FROM active_event);--> statement-breakpoint
CREATE UNIQUE INDEX "events_single_active_uq" ON "events" ("status") WHERE "status" = 'ACTIVE';
