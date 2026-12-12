import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '../../config/database';
import { env } from '../../config/env';
import { adminUsers, permissions, rolePermissions, roles } from '../../db/schema';
import { conflict, forbidden, notFound, unprocessable } from '../../utils/app-error';
import { isForeignKeyViolation, isUniqueViolation } from '../../utils/db-errors';
import { hashPassword } from '../../utils/passwords';

type PermissionGrant = { section: string; action: string };
const permissionKey = ({ section, action }: PermissionGrant) => `${section}:${action}`;
const hasFullAccess = (grants: string[]) => grants.includes('*');

async function selectedPermissions(ids: string[], allowed: string[]) {
  const uniqueIds = [...new Set(ids)];
  if (!uniqueIds.length) return [];
  const rows = await db.select({
    id: permissions.id, section: permissions.section, action: permissions.action,
  }).from(permissions).where(inArray(permissions.id, uniqueIds));
  if (rows.length !== uniqueIds.length) throw unprocessable('One or more permission IDs are invalid', 'INVALID_PERMISSION');
  if (!hasFullAccess(allowed) && rows.some((row) => !allowed.includes(permissionKey(row)))) {
    throw forbidden('You cannot grant permissions you do not have');
  }
  return rows;
}

async function rolePermissionRows(roleId: string) {
  return db.select({
    id: permissions.id, section: permissions.section, action: permissions.action,
    label: permissions.label, description: permissions.description,
  }).from(rolePermissions)
    .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
    .where(eq(rolePermissions.roleId, roleId))
    .orderBy(permissions.section, permissions.action);
}

async function roleDto(role: typeof roles.$inferSelect) {
  return { ...role, permissions: await rolePermissionRows(role.id) };
}

function uniqueError(error: unknown, subject: 'role' | 'user'): never {
  if (isUniqueViolation(error)) {
    throw conflict(subject === 'role' ? 'Role name is already in use' : 'Email is already in use',
      subject === 'role' ? 'DUPLICATE_ROLE_NAME' : 'DUPLICATE_ADMIN_USER_EMAIL');
  }
  throw error;
}

export async function listPermissions() {
  return db.select().from(permissions).orderBy(permissions.section, permissions.action);
}

export async function listRoles() {
  const rows = await db.select().from(roles).orderBy(desc(roles.createdAt));
  return Promise.all(rows.map(roleDto));
}

export async function getRole(id: string) {
  const [role] = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
  if (!role) throw notFound('Role');
  return roleDto(role);
}

export async function createRole(
  input: { name: string; description?: string; permissionIds: string[] },
  actorPermissions: string[],
) {
  const grants = await selectedPermissions(input.permissionIds, actorPermissions);
  try {
    const role = await db.transaction(async (tx) => {
      const [role] = await tx.insert(roles).values({
        name: input.name,
        description: input.description ?? null,
      }).returning();
      if (grants.length) {
        await tx.insert(rolePermissions).values(grants.map((grant) => ({ roleId: role.id, permissionId: grant.id })));
      }
      return role;
    });
    return roleDto(role);
  } catch (error) {
    return uniqueError(error, 'role');
  }
}

export async function updateRole(
  id: string,
  input: { name?: string; description?: string | null; permissionIds?: string[] },
  actorPermissions: string[],
) {
  const [current] = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
  if (!current) throw notFound('Role');
  if (current.isSystem) throw conflict('System roles cannot be changed', 'SYSTEM_ROLE');
  const grants = input.permissionIds === undefined ? undefined
    : await selectedPermissions(input.permissionIds, actorPermissions);
  try {
    const updated = await db.transaction(async (tx) => {
      let updated = current;
      if (input.name !== undefined || input.description !== undefined) {
        const [changed] = await tx.update(roles).set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
        }).where(eq(roles.id, id)).returning();
        if (!changed) throw notFound('Role');
        updated = changed;
      }
      if (grants) {
        await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, id));
        if (grants.length) {
          await tx.insert(rolePermissions).values(grants.map((grant) => ({ roleId: id, permissionId: grant.id })));
        }
      }
      return updated;
    });
    return roleDto(updated);
  } catch (error) {
    return uniqueError(error, 'role');
  }
}

export async function deleteRole(id: string) {
  const [role] = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
  if (!role) throw notFound('Role');
  if (role.isSystem) throw conflict('System roles cannot be deleted', 'SYSTEM_ROLE');
  const [assigned] = await db.select({ id: adminUsers.id }).from(adminUsers)
    .where(eq(adminUsers.roleId, id)).limit(1);
  if (assigned) throw conflict('Role is assigned to admin users', 'ROLE_IN_USE');
  try {
    await db.delete(roles).where(eq(roles.id, id));
  } catch (error) {
    if (isForeignKeyViolation(error)) throw conflict('Role is assigned to admin users', 'ROLE_IN_USE');
    throw error;
  }
  return { deleted: true };
}

async function assertAssignableRole(roleId: string, actorPermissions: string[]) {
  const [role] = await db.select({ id: roles.id }).from(roles).where(eq(roles.id, roleId)).limit(1);
  if (!role) throw notFound('Role');
  if (hasFullAccess(actorPermissions)) return;
  const grants = await rolePermissionRows(roleId);
  if (grants.some((grant) => !actorPermissions.includes(permissionKey(grant)))) {
    throw forbidden('You cannot assign a role with permissions you do not have');
  }
}

async function adminUserDto(id: string) {
  const [row] = await db.select({
    id: adminUsers.id, email: adminUsers.email, createdAt: adminUsers.createdAt, updatedAt: adminUsers.updatedAt,
    role: roles,
  }).from(adminUsers).innerJoin(roles, eq(roles.id, adminUsers.roleId))
    .where(eq(adminUsers.id, id)).limit(1);
  if (!row) throw notFound('Admin user');
  const resolvedRole = await roleDto(row.role);
  return {
    id: row.id, email: row.email, isRootAdmin: false, createdAt: row.createdAt, updatedAt: row.updatedAt,
    role: resolvedRole,
    permissions: resolvedRole.permissions.map(({ section, action }) => permissionKey({ section, action })),
  };
}

export async function listAdminUsers() {
  const rows = await db.select({ id: adminUsers.id }).from(adminUsers).orderBy(desc(adminUsers.createdAt));
  return Promise.all(rows.map(({ id }) => adminUserDto(id)));
}

export async function createAdminUser(
  input: { email: string; password: string; roleId: string },
  actorPermissions: string[],
) {
  if (input.email.toLowerCase() === env.ADMIN_EMAIL.toLowerCase()) {
    throw conflict('The owner email is reserved', 'RESERVED_ADMIN_EMAIL');
  }
  await assertAssignableRole(input.roleId, actorPermissions);
  try {
    const [row] = await db.insert(adminUsers).values({
      email: input.email.toLowerCase(),
      passwordHash: await hashPassword(input.password),
      roleId: input.roleId,
    }).returning({ id: adminUsers.id });
    return adminUserDto(row.id);
  } catch (error) {
    return uniqueError(error, 'user');
  }
}

export async function updateAdminUser(
  id: string,
  input: { email?: string; password?: string; roleId?: string },
  actorId: string,
  actorPermissions: string[],
  isRootAdmin: boolean,
) {
  const [current] = await db.select().from(adminUsers).where(eq(adminUsers.id, id)).limit(1);
  if (!current) throw notFound('Admin user');
  if (input.roleId) {
    if (!isRootAdmin && actorId === id) throw conflict('You cannot change your own role', 'SELF_ROLE_CHANGE');
    await assertAssignableRole(input.roleId, actorPermissions);
  }
  if (input.email?.toLowerCase() === env.ADMIN_EMAIL.toLowerCase()) {
    throw conflict('The owner email is reserved', 'RESERVED_ADMIN_EMAIL');
  }
  try {
    await db.update(adminUsers).set({
      ...(input.email ? { email: input.email.toLowerCase() } : {}),
      ...(input.password ? { passwordHash: await hashPassword(input.password) } : {}),
      ...(input.roleId ? { roleId: input.roleId } : {}),
    }).where(eq(adminUsers.id, id));
    return adminUserDto(id);
  } catch (error) {
    return uniqueError(error, 'user');
  }
}

export async function deleteAdminUser(id: string, actorId: string, isRootAdmin: boolean) {
  const [user] = await db.select({ id: adminUsers.id }).from(adminUsers)
    .where(eq(adminUsers.id, id)).limit(1);
  if (!user) throw notFound('Admin user');
  if (!isRootAdmin && actorId === id) throw conflict('You cannot delete your own account', 'SELF_DELETE');
  await db.delete(adminUsers).where(eq(adminUsers.id, id));
  return { deleted: true };
}

export async function adminUserById(id: string) {
  return adminUserDto(id);
}
