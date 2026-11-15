-- Parent deletion removes dependent operational and audit records.
DROP TRIGGER IF EXISTS checkin_attempts_immutable ON checkin_attempts;
DROP TRIGGER IF EXISTS entries_immutable ON entries;

ALTER TABLE counter_sessions DROP CONSTRAINT counter_sessions_counter_id_counters_id_fk;
ALTER TABLE entries DROP CONSTRAINT entries_attendee_id_attendees_id_fk;
ALTER TABLE entries DROP CONSTRAINT entries_counter_id_counters_id_fk;
ALTER TABLE entries DROP CONSTRAINT entries_event_id_events_id_fk;
ALTER TABLE entries DROP CONSTRAINT entries_session_id_counter_sessions_id_fk;
ALTER TABLE checkin_attempts DROP CONSTRAINT checkin_attempts_attendee_id_attendees_id_fk;
ALTER TABLE checkin_attempts DROP CONSTRAINT checkin_attempts_event_id_events_id_fk;
ALTER TABLE checkin_attempts DROP CONSTRAINT checkin_attempts_counter_id_counters_id_fk;
ALTER TABLE checkin_attempts DROP CONSTRAINT checkin_attempts_session_id_counter_sessions_id_fk;
ALTER TABLE checkin_attempts DROP CONSTRAINT checkin_attempts_entry_id_entries_id_fk;

ALTER TABLE counter_sessions
  ADD CONSTRAINT counter_sessions_counter_id_counters_id_fk
  FOREIGN KEY (counter_id) REFERENCES counters(id) ON DELETE CASCADE;
ALTER TABLE entries
  ADD CONSTRAINT entries_attendee_id_attendees_id_fk
  FOREIGN KEY (attendee_id) REFERENCES attendees(id) ON DELETE CASCADE;
ALTER TABLE entries
  ADD CONSTRAINT entries_counter_id_counters_id_fk
  FOREIGN KEY (counter_id) REFERENCES counters(id) ON DELETE CASCADE;
ALTER TABLE entries
  ADD CONSTRAINT entries_event_id_events_id_fk
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE;
ALTER TABLE entries
  ADD CONSTRAINT entries_session_id_counter_sessions_id_fk
  FOREIGN KEY (session_id) REFERENCES counter_sessions(id) ON DELETE CASCADE;
ALTER TABLE checkin_attempts
  ADD CONSTRAINT checkin_attempts_attendee_id_attendees_id_fk
  FOREIGN KEY (attendee_id) REFERENCES attendees(id) ON DELETE CASCADE;
ALTER TABLE checkin_attempts
  ADD CONSTRAINT checkin_attempts_event_id_events_id_fk
  FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE;
ALTER TABLE checkin_attempts
  ADD CONSTRAINT checkin_attempts_counter_id_counters_id_fk
  FOREIGN KEY (counter_id) REFERENCES counters(id) ON DELETE CASCADE;
ALTER TABLE checkin_attempts
  ADD CONSTRAINT checkin_attempts_session_id_counter_sessions_id_fk
  FOREIGN KEY (session_id) REFERENCES counter_sessions(id) ON DELETE CASCADE;
ALTER TABLE checkin_attempts
  ADD CONSTRAINT checkin_attempts_entry_id_entries_id_fk
  FOREIGN KEY (entry_id) REFERENCES entries(id) ON DELETE CASCADE;

CREATE TRIGGER checkin_attempts_immutable BEFORE UPDATE ON checkin_attempts
  FOR EACH ROW EXECUTE FUNCTION kratu_block_audit_mutation();
CREATE TRIGGER entries_immutable BEFORE UPDATE ON entries
  FOR EACH ROW EXECUTE FUNCTION kratu_block_audit_mutation();
