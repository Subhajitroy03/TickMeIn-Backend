import bcrypt from 'bcryptjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { adminUsers, permissions, rolePermissions, roles } from '../src/db/schema';
import { adminToken, api, asAdmin, makeCounter, resetDb, seedEvent } from './helpers';

let ownerToken: string;

beforeEach(async () => {
  await resetDb();
  await seedEvent();
  ownerToken = await adminToken();
});

async function permissionCatalog() {
  const response = await asAdmin(ownerToken).get('/api/v1/admin/permissions');
  expect(response.status).toBe(200);
  return response.body.data as Array<{ id: string; section: string; action: string; label: string; description: string }>;
}

async function createRole(name: string, permissionIds: string[] = []) {
  const response = await asAdmin(ownerToken).post('/api/v1/admin/roles')
    .send({ name, description: `${name} description`, permissionIds });
  expect(response.status).toBe(201);
  return response.body.data as {
    id: string;
    name: string;
    isSystem: boolean;
    permissions: Array<{ id: string; section: string; action: string }>;
  };
}

async function createAdmin(email: string, roleId: string, password = 'TestAdmin#123') {
  return asAdmin(ownerToken).post('/api/v1/admin/users').send({ email, password, roleId });
}

async function login(email: string, password = 'TestAdmin#123') {
  return api().post('/api/v1/auth/admin/login').send({ email, password });
}

function findPermission(
  catalog: Array<{ id: string; section: string; action: string }>,
  section: string,
  action: string,
) {
  const permission = catalog.find((item) => item.section === section && item.action === action);
  if (!permission) throw new Error(`Missing permission ${section}:${action}`);
  return permission;
}

describe('role and permission catalog', () => {
  it('returns the complete 25-entry permission catalog and requires roles:view', async () => {
    expect((await api().get('/api/v1/admin/permissions')).status).toBe(401);
    const catalog = await permissionCatalog();
    expect(catalog).toHaveLength(25);
    expect(catalog.map(({ section, action }) => `${section}:${action}`).sort()).toEqual([
      'attendees:configure', 'attendees:create', 'attendees:delete', 'attendees:export', 'attendees:generate_ids',
      'attendees:import', 'attendees:mail', 'attendees:manage_fields', 'attendees:restore', 'attendees:update',
      'attendees:view', 'counters:create', 'counters:manage',
      'counters:update', 'counters:view', 'events:create', 'events:manage',
      'events:update', 'events:view', 'reports:update', 'reports:view',
      'roles:manage', 'roles:view', 'users:manage', 'users:view',
    ].sort());
  });

  it('owner profile has full access and user profile exposes flat permissions', async () => {
    const owner = await asAdmin(ownerToken).get('/api/v1/auth/admin/me');
    expect(owner.status).toBe(200);
    expect(owner.body.data).toMatchObject({ isRootAdmin: true, role: { name: 'Owner' }, permissions: ['*'] });

    const catalog = await permissionCatalog();
    const role = await createRole('Read-only operator', [
      findPermission(catalog, 'events', 'view').id,
      findPermission(catalog, 'reports', 'view').id,
    ]);
    const created = await createAdmin('profile@checkmein.test', role.id);
    expect(created.status).toBe(201);
    const authenticated = await login('profile@checkmein.test');
    expect(authenticated.status).toBe(200);
    expect(authenticated.body.data.admin.permissions.sort()).toEqual(['events:view', 'reports:view']);

    const me = await asAdmin(authenticated.body.data.token).get('/api/v1/auth/admin/me');
    expect(me.status).toBe(200);
    expect(me.body.data).toMatchObject({
      email: 'profile@checkmein.test',
      isRootAdmin: false,
      role: { name: 'Read-only operator' },
    });
    expect(me.body.data.permissions.sort()).toEqual(['events:view', 'reports:view']);
  });
});

describe('role CRUD and role safety rules', () => {
  it('creates, lists, reads, updates, replaces, and clears role permissions', async () => {
    const catalog = await permissionCatalog();
    const eventView = findPermission(catalog, 'events', 'view');
    const counterView = findPermission(catalog, 'counters', 'view');
    const role = await createRole('Dynamic role', [eventView.id]);
    expect(role.permissions.map((permission) => permission.section + ':' + permission.action))
      .toEqual(['events:view']);

    expect((await asAdmin(ownerToken).get('/api/v1/admin/roles')).body.data
      .some((item: { id: string }) => item.id === role.id)).toBe(true);
    expect((await asAdmin(ownerToken).get(`/api/v1/admin/roles/${role.id}`)).body.data.id).toBe(role.id);

    const updated = await asAdmin(ownerToken).put(`/api/v1/admin/roles/${role.id}`)
      .send({ name: 'Dynamic role updated', description: null, permissionIds: [counterView.id] });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ name: 'Dynamic role updated', description: null });
    expect(updated.body.data.permissions.map((permission: { section: string; action: string }) =>
      `${permission.section}:${permission.action}`)).toEqual(['counters:view']);

    const cleared = await asAdmin(ownerToken).put(`/api/v1/admin/roles/${role.id}`).send({ permissionIds: [] });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.permissions).toEqual([]);
  });

  it('validates role input, IDs, duplicate names, and unknown permissions', async () => {
    expect((await asAdmin(ownerToken).post('/api/v1/admin/roles').send({ name: '' })).status).toBe(422);
    expect((await asAdmin(ownerToken).post('/api/v1/admin/roles').send({ name: 'Valid', permissionIds: ['not-a-uuid'] })).status).toBe(422);
    expect((await asAdmin(ownerToken).get('/api/v1/admin/roles/not-a-uuid')).status).toBe(422);
    expect((await asAdmin(ownerToken).get('/api/v1/admin/roles/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await asAdmin(ownerToken).put('/api/v1/admin/roles/00000000-0000-4000-8000-000000000000').send({})).status).toBe(422);

    await createRole('Unique role');
    expect((await asAdmin(ownerToken).post('/api/v1/admin/roles').send({ name: 'Unique role' })).status).toBe(409);
    expect((await asAdmin(ownerToken).put('/api/v1/admin/roles/00000000-0000-4000-8000-000000000000')
      .send({ name: 'Missing' })).status).toBe(404);

    const missingPermissionId = '00000000-0000-4000-8000-000000000000';
    expect((await asAdmin(ownerToken).post('/api/v1/admin/roles')
      .send({ name: 'Invalid grants', permissionIds: [missingPermissionId] })).status).toBe(422);
  });

  it('blocks editing or deleting system roles', async () => {
    const [permission] = await db.select().from(permissions).limit(1);
    const [systemRole] = await db.insert(roles).values({
      name: 'System role fixture',
      description: 'Migration-style system role',
      isSystem: true,
    }).returning();
    await db.insert(rolePermissions).values({ roleId: systemRole.id, permissionId: permission.id });

    expect((await asAdmin(ownerToken).put(`/api/v1/admin/roles/${systemRole.id}`)
      .send({ name: 'Changed' })).status).toBe(409);
    expect((await asAdmin(ownerToken).delete(`/api/v1/admin/roles/${systemRole.id}`)).body.error.code).toBe('SYSTEM_ROLE');
  });

  it('blocks deleting assigned roles and allows deletion after unassignment', async () => {
    const role = await createRole('Assigned role');
    const created = await createAdmin('assigned@checkmein.test', role.id);
    expect(created.status).toBe(201);
    expect((await asAdmin(ownerToken).delete(`/api/v1/admin/roles/${role.id}`)).body.error.code).toBe('ROLE_IN_USE');

    expect((await asAdmin(ownerToken).delete(`/api/v1/admin/users/${created.body.data.id}`)).body.data.deleted).toBe(true);
    expect((await asAdmin(ownerToken).delete(`/api/v1/admin/roles/${role.id}`)).body.data.deleted).toBe(true);
    expect((await asAdmin(ownerToken).get(`/api/v1/admin/roles/${role.id}`)).status).toBe(404);
  });
});

describe('admin user CRUD and account safety rules', () => {
  it('creates, lists, updates email/password/role, rejects duplicate and reserved email, and deletes users', async () => {
    const role = await createRole('Admin user role');
    const created = await createAdmin('person@checkmein.test', role.id);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ email: 'person@checkmein.test', role: { id: role.id, name: 'Admin user role' } });
    expect(JSON.stringify(created.body)).not.toMatch(/passwordHash|password_hash|\$2[aby]\$/);

    expect((await asAdmin(ownerToken).get('/api/v1/admin/users')).body.data
      .some((item: { id: string }) => item.id === created.body.data.id)).toBe(true);
    expect((await createAdmin('person@checkmein.test', role.id)).status).toBe(409);
    expect((await createAdmin('admin@checkmein.test', role.id)).body.error.code).toBe('RESERVED_ADMIN_EMAIL');

    const secondRole = await createRole('Second role');
    const updated = await asAdmin(ownerToken).put(`/api/v1/admin/users/${created.body.data.id}`)
      .send({ email: 'updated@checkmein.test', password: 'Updated#Pass123', roleId: secondRole.id });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toMatchObject({ email: 'updated@checkmein.test', role: { id: secondRole.id } });

    expect((await login('person@checkmein.test', 'TestAdmin#123')).status).toBe(401);
    expect((await login('updated@checkmein.test', 'TestAdmin#123')).status).toBe(401);
    expect((await login('updated@checkmein.test', 'Updated#Pass123')).status).toBe(200);
    expect((await asAdmin(ownerToken).delete(`/api/v1/admin/users/${created.body.data.id}`)).body.data.deleted).toBe(true);
    expect((await login('updated@checkmein.test', 'Updated#Pass123')).status).toBe(401);
  });

  it('validates user input and IDs', async () => {
    const role = await createRole('Validation role');
    expect((await createAdmin('not-an-email', role.id)).status).toBe(422);
    expect((await createAdmin('valid@checkmein.test', role.id, 'short')).status).toBe(422);
    expect((await asAdmin(ownerToken).post('/api/v1/admin/users')
      .send({ email: 'missing@checkmein.test', password: 'Valid#Pass123', roleId: 'not-a-uuid' })).status).toBe(422);
    expect((await asAdmin(ownerToken).post('/api/v1/admin/users')
      .send({ email: 'missing@checkmein.test', password: 'Valid#Pass123', roleId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
    expect((await asAdmin(ownerToken).put('/api/v1/admin/users/not-a-uuid').send({ email: 'new@checkmein.test' })).status).toBe(422);
    expect((await asAdmin(ownerToken).put('/api/v1/admin/users/00000000-0000-4000-8000-000000000000').send({})).status).toBe(422);
    expect((await asAdmin(ownerToken).put('/api/v1/admin/users/00000000-0000-4000-8000-000000000000')
      .send({ email: 'new@checkmein.test' })).status).toBe(404);
  });

  it('prevents non-owner users from changing or deleting themselves', async () => {
    const catalog = await permissionCatalog();
    const role = await createRole('Users manager', [
      findPermission(catalog, 'users', 'manage').id,
      findPermission(catalog, 'users', 'view').id,
    ]);
    const created = await createAdmin('self@checkmein.test', role.id);
    const authenticated = await login('self@checkmein.test');
    const token = authenticated.body.data.token;

    expect((await asAdmin(token).put(`/api/v1/admin/users/${created.body.data.id}`)
      .send({ roleId: role.id })).status).toBe(409);
    expect((await asAdmin(token).delete(`/api/v1/admin/users/${created.body.data.id}`)).body.error.code).toBe('SELF_DELETE');

    const changedEmail = await asAdmin(token).put(`/api/v1/admin/users/${created.body.data.id}`)
      .send({ email: 'self2@checkmein.test' });
    expect(changedEmail.status).toBe(200);
  });
});

describe('permission enforcement and delegation', () => {
  it('enforces section/action permissions and ignores frontend-only permission hiding', async () => {
    const catalog = await permissionCatalog();
    const eventView = findPermission(catalog, 'events', 'view');
    const role = await createRole('Event reader', [eventView.id]);
    const created = await createAdmin('reader@checkmein.test', role.id);
    expect(created.status).toBe(201);
    const authenticated = await login('reader@checkmein.test');
    expect(authenticated.status).toBe(200);
    const token = authenticated.body.data.token;

    expect((await asAdmin(token).get('/api/v1/admin/events')).status).toBe(200);
    expect((await asAdmin(token).get('/api/v1/admin/counters')).status).toBe(403);
    expect((await asAdmin(token).post('/api/v1/admin/events').send({ eventName: 'Denied', eventDate: '2027-01-01' })).status).toBe(403);
  });

  it('resolves permission changes dynamically on existing tokens', async () => {
    const catalog = await permissionCatalog();
    const eventView = findPermission(catalog, 'events', 'view');
    const counterView = findPermission(catalog, 'counters', 'view');
    const role = await createRole('Dynamic permissions', [eventView.id]);
    await createAdmin('dynamic@checkmein.test', role.id);
    const token = (await login('dynamic@checkmein.test')).body.data.token;

    expect((await asAdmin(token).get('/api/v1/admin/events')).status).toBe(200);
    expect((await asAdmin(token).get('/api/v1/admin/counters')).status).toBe(403);

    const dynamicUpdate = await asAdmin(ownerToken).put(`/api/v1/admin/roles/${role.id}`)
      .send({ permissionIds: [eventView.id, counterView.id] });
    expect(dynamicUpdate.status).toBe(200);
    const countersAfterGrant = await asAdmin(token).get('/api/v1/admin/counters');
    expect(countersAfterGrant.status).toBe(200);
    expect((await asAdmin(token).get('/api/v1/auth/admin/me')).body.data.permissions.sort())
      .toEqual(['counters:view', 'events:view']);

    await asAdmin(ownerToken).put(`/api/v1/admin/roles/${role.id}`).send({ permissionIds: [] });
    expect((await asAdmin(token).get('/api/v1/admin/events')).status).toBe(403);
  });

  it('invalidates deleted accounts on the next request', async () => {
    const role = await createRole('Temporary role');
    const created = await createAdmin('deleted@checkmein.test', role.id);
    const token = (await login('deleted@checkmein.test')).body.data.token;
    expect((await asAdmin(token).get('/api/v1/auth/admin/me')).status).toBe(200);

    expect((await asAdmin(ownerToken).delete(`/api/v1/admin/users/${created.body.data.id}`)).status).toBe(200);
    const response = await asAdmin(token).get('/api/v1/auth/admin/me');
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('INVALID_TOKEN');
  });

  it('prevents granting and assigning permissions higher than the actor has', async () => {
    const catalog = await permissionCatalog();
    const roleManage = findPermission(catalog, 'roles', 'manage');
    const roleView = findPermission(catalog, 'roles', 'view');
    const eventsView = findPermission(catalog, 'events', 'view');
    const eventsManage = findPermission(catalog, 'events', 'manage');
    const roleManager = await createRole('Role manager only', [roleManage.id, roleView.id]);
    await createAdmin('rolemanager@checkmein.test', roleManager.id);
    const token = (await login('rolemanager@checkmein.test')).body.data.token;

    expect((await asAdmin(token).post('/api/v1/admin/roles')
      .send({ name: 'Escalated role', permissionIds: [eventsView.id] })).status).toBe(403);

    const restrictedRole = await createRole('No user permission', [eventsView.id]);
    expect((await asAdmin(token).post('/api/v1/admin/users')
      .send({ email: 'denied@checkmein.test', password: 'Denied#Pass123', roleId: restrictedRole.id })).status).toBe(403);

    const fullRoleManager = await createRole('Role and user manager', [
      roleManage.id, roleView.id,
      findPermission(catalog, 'users', 'manage').id,
    ]);
    await createAdmin('fullrolemanager@checkmein.test', fullRoleManager.id);
    const fullToken = (await login('fullrolemanager@checkmein.test')).body.data.token;
    expect((await asAdmin(fullToken).post('/api/v1/admin/roles')
      .send({ name: 'Too high', permissionIds: [eventsManage.id] })).status).toBe(403);
  });

  it('rejects unauthenticated, malformed, and wrong-role admin requests', async () => {
    expect((await api().get('/api/v1/admin/roles')).status).toBe(401);
    expect((await api().get('/api/v1/admin/roles').set('Authorization', 'Bearer not-a-jwt')).body.error.code).toBe('INVALID_TOKEN');
    expect((await api().get('/api/v1/admin/roles').set('Authorization', 'Bearer')).status).toBe(401);

    const counter = await makeCounter(1);
    const counterLogin = await api().post('/api/v1/auth/counter/login')
      .send({ loginId: counter.loginId, password: 'Counter#Pass1' });
    expect(counterLogin.status).toBe(200);
    expect((await asAdmin(counterLogin.body.data.token).get('/api/v1/admin/roles')).status).toBe(403);
  });

  it('does not expose password hashes and normalizes user email', async () => {
    const role = await createRole('Security role');
    const created = await createAdmin('UPPER@Tickmein.Test', role.id);
    expect(created.status).toBe(201);
    expect(created.body.data.email).toBe('upper@tickmein.test');
    expect(JSON.stringify(created.body)).not.toContain(bcrypt.hashSync('TestAdmin#123', 4));
    expect(JSON.stringify(created.body)).not.toMatch(/passwordHash|password_hash|\$2[aby]\$/);
  });
});
