INSERT INTO "permissions" ("section", "action", "label", "description")
VALUES ('attendees', 'restore', 'Restore attendees', 'Restore archived attendee records')
ON CONFLICT ("section", "action") DO NOTHING;
--> statement-breakpoint
INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT existing_grants."role_id", restore_permission."id"
FROM "role_permissions" AS existing_grants
JOIN "permissions" AS update_permission
  ON update_permission."id" = existing_grants."permission_id"
 AND update_permission."section" = 'attendees'
 AND update_permission."action" = 'update'
CROSS JOIN "permissions" AS restore_permission
WHERE restore_permission."section" = 'attendees'
  AND restore_permission."action" = 'restore'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
--> statement-breakpoint
CREATE TRIGGER "event_audit_logs_immutable" BEFORE UPDATE OR DELETE ON "event_audit_logs"
  FOR EACH ROW EXECUTE FUNCTION checkmein_block_audit_mutation();
