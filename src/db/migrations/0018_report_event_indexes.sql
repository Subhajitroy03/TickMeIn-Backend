CREATE INDEX IF NOT EXISTS "entries_event_scanned_idx" ON "entries" USING btree ("event_id","scanned_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attempts_event_attempted_idx" ON "checkin_attempts" USING btree ("event_id","attempted_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "attempts_event_status_attempted_idx" ON "checkin_attempts" USING btree ("event_id","status","attempted_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "counters_event_idx" ON "counters" USING btree ("event_id");
