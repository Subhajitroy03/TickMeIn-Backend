CREATE TABLE "roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" varchar(100) NOT NULL,
	"description" text,
	"is_system" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roles_name_unique" UNIQUE("name")
);--> statement-breakpoint
CREATE TABLE "permissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"section" varchar(40) NOT NULL,
	"action" varchar(30) NOT NULL,
	"label" varchar(120) NOT NULL,
	"description" text
);--> statement-breakpoint
CREATE UNIQUE INDEX "permissions_section_action_uq" ON "permissions" ("section","action");--> statement-breakpoint
CREATE TABLE "role_permissions" (
	"role_id" uuid NOT NULL,
	"permission_id" uuid NOT NULL,
	CONSTRAINT "role_permissions_role_id_permission_id_pk" PRIMARY KEY("role_id","permission_id")
);--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_id_permissions_id_fk" FOREIGN KEY ("permission_id") REFERENCES "permissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "permissions" ("section", "action", "label", "description") VALUES
	('attendees', 'view', 'View attendees', 'List and view attendee records and activity'),
	('attendees', 'create', 'Create attendees', 'Create attendee records'),
	('attendees', 'update', 'Update attendees', 'Edit attendee records'),
	('attendees', 'delete', 'Delete attendees', 'Delete attendee records'),
	('attendees', 'import', 'Import attendees', 'Preview and confirm attendee imports'),
	('attendees', 'export', 'Export attendees', 'Download attendee exports'),
	('counters', 'view', 'View counters', 'List and view counters and activity'),
	('counters', 'create', 'Create counters', 'Create counter accounts'),
	('counters', 'update', 'Update counters', 'Edit counter details'),
	('counters', 'manage', 'Manage counters', 'Change counter status and reset passwords'),
	('events', 'view', 'View events', 'List and view events'),
	('events', 'create', 'Create events', 'Create events'),
	('events', 'update', 'Update events', 'Edit event details'),
	('events', 'manage', 'Manage events', 'Activate and deactivate events'),
	('reports', 'view', 'View reports', 'Read reports and check-in history'),
	('reports', 'update', 'Update reports', 'Update check-in attempt status'),
	('roles', 'view', 'View roles and permissions', 'Read role and permission definitions'),
	('roles', 'manage', 'Manage roles and permissions', 'Create, edit, and delete roles and assign permissions'),
	('users', 'view', 'View admin users', 'List admin user accounts'),
	('users', 'manage', 'Manage admin users', 'Create, edit, and delete admin user accounts and assign roles');--> statement-breakpoint
INSERT INTO "roles" ("name", "description", "is_system")
	VALUES ('Legacy Full Access', 'Migrated from the former all-access moderator accounts', true);--> statement-breakpoint
INSERT INTO "role_permissions" ("role_id", "permission_id")
	SELECT "roles"."id", "permissions"."id"
	FROM "roles" CROSS JOIN "permissions"
	WHERE "roles"."name" = 'Legacy Full Access';--> statement-breakpoint
ALTER TABLE "moderators" RENAME TO "admin_users";--> statement-breakpoint
ALTER TABLE "admin_users" RENAME CONSTRAINT "moderators_email_unique" TO "admin_users_email_unique";--> statement-breakpoint
ALTER TABLE "admin_users" DROP COLUMN "role";--> statement-breakpoint
ALTER TABLE "admin_users" ADD COLUMN "role_id" uuid;--> statement-breakpoint
UPDATE "admin_users" SET "role_id" = (SELECT "id" FROM "roles" WHERE "name" = 'Legacy Full Access');--> statement-breakpoint
ALTER TABLE "admin_users" ALTER COLUMN "role_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "admin_users_role_id_idx" ON "admin_users" ("role_id");--> statement-breakpoint
ALTER TABLE "admin_users" ADD CONSTRAINT "admin_users_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE no action;
