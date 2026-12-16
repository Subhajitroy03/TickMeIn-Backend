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
$$ LANGUAGE plpgsql;
--> statement-breakpoint
ALTER TABLE "counters" DROP CONSTRAINT "counters_device_id_unique";
--> statement-breakpoint
ALTER TABLE "counters" DROP COLUMN "device_id";
--> statement-breakpoint
ALTER TABLE "counter_sessions" DROP COLUMN "device_id_snapshot";
--> statement-breakpoint
ALTER TABLE "entries" DROP COLUMN "device_id_snapshot";
--> statement-breakpoint
ALTER TABLE "checkin_attempts" DROP COLUMN "device_id_snapshot";
