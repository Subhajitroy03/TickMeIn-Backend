-- Audit history is append-only. UPDATE and DELETE on these tables are rejected at the database level,
-- so no application code path (or accidental query) can alter or remove an audit record.
-- (TRUNCATE is intentionally not blocked: it is an operator/test action, never issued by the application.)
CREATE OR REPLACE FUNCTION kratu_block_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Audit records are immutable (% on %)', TG_OP, TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER checkin_attempts_immutable BEFORE UPDATE OR DELETE ON checkin_attempts
  FOR EACH ROW EXECUTE FUNCTION kratu_block_audit_mutation();
--> statement-breakpoint
CREATE TRIGGER entries_immutable BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION kratu_block_audit_mutation();
