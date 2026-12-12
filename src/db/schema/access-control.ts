import { pgTable, primaryKey, text, timestamp, uniqueIndex, uuid, varchar, boolean } from 'drizzle-orm/pg-core';

export const roles = pgTable('roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 100 }).notNull().unique(),
  description: text('description'),
  isSystem: boolean('is_system').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

export const permissions = pgTable('permissions', {
  id: uuid('id').primaryKey().defaultRandom(),
  section: varchar('section', { length: 40 }).notNull(),
  action: varchar('action', { length: 30 }).notNull(),
  label: varchar('label', { length: 120 }).notNull(),
  description: text('description'),
}, (table) => [
  uniqueIndex('permissions_section_action_uq').on(table.section, table.action),
]);

export const rolePermissions = pgTable('role_permissions', {
  roleId: uuid('role_id').notNull().references(() => roles.id, { onDelete: 'cascade' }),
  permissionId: uuid('permission_id').notNull().references(() => permissions.id, { onDelete: 'cascade' }),
}, (table) => [
  primaryKey({ columns: [table.roleId, table.permissionId] }),
]);

export type Role = typeof roles.$inferSelect;
export type Permission = typeof permissions.$inferSelect;
