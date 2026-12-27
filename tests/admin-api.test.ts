import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { sql } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { adminToken, api, asAdmin, counterLogin, makeAttendee, makeCounter, resetDb, seedEvent } from './helpers';

let at: string;
beforeEach(async () => { await resetDb(); await seedEvent(); at = await adminToken(); });

describe('attendee management', () => {
  it('exports attendees as a protected, formatted XLSX workbook', async () => {
    await makeAttendee('EXPORT-1', { name: 'Exported Person', company: 'Export Co' });

    expect((await api().get('/api/v1/admin/export/attendees')).status).toBe(401);
    expect((await api().get('/api/admin/export/attendees')).status).toBe(404);
    const r = await asAdmin(at).get('/api/v1/admin/export/attendees').buffer(true)
      .parse((res, cb) => { const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); });

    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/spreadsheetml/);
    expect(r.headers['content-disposition']).toMatch(/attachment; filename="attendees-\d{8}\.xlsx"/);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.body as ExcelJS.Buffer);
    const ws = wb.worksheets[0];
    expect(ws.getRow(1).getCell(1).value).toBe('Attendee ID');
    expect(ws.getRow(1).getCell(2).value).toBe('Order ID');
    expect(ws.getRow(1).getCell(3).value).toBe('Scan ID');
    expect(ws.getRow(1).font.bold).toBe(true);
    expect(ws.views[0].state).toBe('frozen');
    expect(ws.autoFilter).toBeTruthy();
    expect(ws.getRow(2).getCell(2).value).toBe('EXPORT-1');
    expect(ws.getRow(2).getCell(3).value).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
  });

  it('creates, reads, updates and deletes an attendee; blocks duplicate Order IDs', async () => {
    const c = await asAdmin(at).post('/api/v1/admin/attendees').send({ orderId: 'K-100', name: 'Dana', contactNo: '0123456789', email: '', mealPreference: 'non-veg' });
    expect(c.status).toBe(201);
    expect(c.body.data).toMatchObject({ orderId: 'K-100', contactNo: '0123456789', email: null, company: null, mealPreference: 'NON_VEG' });
    expect((await asAdmin(at).post('/api/v1/admin/attendees').send({ orderId: 'K-100', name: 'Other' })).status).toBe(409);
    const id = c.body.data.id;
    expect((await asAdmin(at).get(`/api/v1/admin/attendees/${id}`)).body.data.entryStats.totalEntries).toBe(0);
    const u = await asAdmin(at).put(`/api/v1/admin/attendees/${id}`).send({ company: 'NewCo', contactNo: null });
    expect(u.body.data).toMatchObject({ company: 'NewCo', contactNo: null, name: 'Dana' });
    expect((await asAdmin(at).delete(`/api/v1/admin/attendees/${id}`)).status).toBe(200);
    expect((await asAdmin(at).get(`/api/v1/admin/attendees/${id}`)).status).toBe(404);
  });

  it('searches by order id, name and contact number with pagination', async () => {
    for (let i = 1; i <= 30; i++) await makeAttendee(`ORD-${String(i).padStart(3, '0')}`, { name: i === 7 ? 'Zelda Special' : `Person ${i}`, contactNo: `90000000${String(i).padStart(2, '0')}` });
    const get = (q: string) => asAdmin(at).get(`/api/v1/admin/attendees?${q}`);
    expect((await get('pageSize=10&page=3')).body.data.items).toHaveLength(10);
    expect((await get('pageSize=10')).body.data.pagination).toMatchObject({ total: 30, totalPages: 3 });
    expect((await get('orderId=ORD-007')).body.data.items.map((a: { orderId: string }) => a.orderId)).toEqual(['ORD-007']);
    expect((await get('name=zelda')).body.data.pagination.total).toBe(1);
    expect((await get('contactNo=9000000012')).body.data.items[0].orderId).toBe('ORD-012');
    expect((await get('q=ORD-02')).body.data.pagination.total).toBe(10);
    expect((await get('pageSize=500')).status).toBe(422);
    expect(JSON.stringify((await get('')).body)).not.toMatch(/PRESENT|ABSENT|attendance/i);
  });

  it('treats search input as data (no SQL injection / wildcard abuse)', async () => {
    await makeAttendee('SAFE-1');
    const r = await asAdmin(at).get(`/api/v1/admin/attendees?q=${encodeURIComponent("' OR 1=1; DROP TABLE attendees;--")}`);
    expect(r.status).toBe(200);
    expect(r.body.data.pagination.total).toBe(0);
    expect((await asAdmin(at).get('/api/v1/admin/attendees?q=%25')).body.data.pagination.total).toBe(0); // "%" is escaped, not a wildcard
  });
});

describe('counter management', () => {
  it('creates counters (hash never exposed), lists, reads, updates, and rejects duplicates', async () => {
    const eventId = (await asAdmin(at).get('/api/v1/admin/events')).body.data[0].id as string;
    const counterFields = { counterId: 'C-A', loginId: 'L-A', password: 'Sup3rSecret!', assignedOperator: 'Op A' };
    const body = { eventId, ...counterFields };
    expect((await asAdmin(at).post('/api/v1/admin/counters').send(counterFields)).status).toBe(422);
    expect((await asAdmin(at).post('/api/v1/admin/counters')
      .send({ ...body, eventId: '00000000-0000-4000-8000-000000000000' })).status).toBe(404);
    const c = await asAdmin(at).post('/api/v1/admin/counters').send(body);
    expect(c.status).toBe(201);
    expect(c.body.data).toMatchObject({ counterId: 'C-A', isEnabled: true, liveStatus: 'INACTIVE' });
    expect(c.body.data).not.toHaveProperty('deviceId');
    expect(JSON.stringify(c.body)).not.toMatch(/passwordHash|password_hash|\$2[aby]\$|Sup3rSecret/);
    for (const field of ['counterId', 'loginId'] as const) {
      const dup = await asAdmin(at).post('/api/v1/admin/counters').send({ ...body, counterId: 'C-B', loginId: 'L-B', [field]: body[field] });
      expect(dup.status).toBe(409);
    }
    const id = c.body.data.id;
    const u = await asAdmin(at).put(`/api/v1/admin/counters/${id}`).send({ assignedOperator: 'Op Z' });
    expect(u.body.data).toMatchObject({ assignedOperator: 'Op Z' });
    expect(u.body.data).not.toHaveProperty('deviceId');
    const g = await asAdmin(at).get(`/api/v1/admin/counters/${id}`);
    expect(g.body.data.totalEntries).toBe(0);
    const l = await asAdmin(at).get('/api/v1/admin/counters');
    expect(l.body.data.items).toHaveLength(1);
    expect(JSON.stringify(l.body)).not.toMatch(/passwordHash|\$2[aby]\$/);
    expect(JSON.stringify(l.body)).not.toMatch(/deviceId|device_id/i);
    expect((await asAdmin(at).get('/api/v1/admin/counters?sortBy=deviceId')).status).toBe(422);
    expect((await asAdmin(at).post('/api/v1/admin/counters').send({ ...body, counterId: 'x', password: 'short' })).status).toBe(422);
    expect((await asAdmin(at).get('/api/v1/admin/counters/not-a-uuid')).status).toBe(422);
    expect((await asAdmin(at).get('/api/v1/admin/counters/00000000-0000-4000-8000-000000000000')).status).toBe(404);
  });

  it('prevents reassignment while an active counter session exists', async () => {
    const counter = await makeCounter(1);
    const session = await counterLogin(1);
    expect(session.status).toBe(200);
    const otherEvent = await asAdmin(at).post('/api/v1/admin/events')
      .send({ eventName: 'Counter destination', eventDate: '2027-01-10', timezone: 'UTC' });
    const reassignment = await asAdmin(at).put(`/api/v1/admin/counters/${counter.id}`)
      .send({ eventId: otherEvent.body.data.id });
    expect(reassignment.status).toBe(409);
    expect(reassignment.body.error.code).toBe('COUNTER_SESSION_ACTIVE');
  });

  it('re-enabling a counter lets it log in again', async () => {
    const c = await makeCounter(1);
    await asAdmin(at).patch(`/api/v1/admin/counters/${c.id}/status`).send({ isEnabled: false });
    expect((await api().post('/api/v1/auth/counter/login').send({ loginId: 'COUNTER_LOGIN_01', password: 'Counter#Pass1' })).status).toBe(403);
    await asAdmin(at).patch(`/api/v1/admin/counters/${c.id}/status`).send({ isEnabled: true });
    expect((await api().post('/api/v1/auth/counter/login').send({ loginId: 'COUNTER_LOGIN_01', password: 'Counter#Pass1' })).status).toBe(200);
  });
});

describe('role and permission management', () => {
  it('creates roles and admin users, enforces assigned permissions dynamically, and removes users', async () => {
    const permissions = (await asAdmin(at).get('/api/v1/admin/permissions')).body.data;
    const grantIds = permissions
      .filter((permission: { section: string; action: string }) =>
        (permission.section === 'events' && permission.action === 'view')
        || (permission.section === 'roles' && permission.action === 'manage')
        || (permission.section === 'users' && permission.action === 'manage'))
      .map((permission: { id: string }) => permission.id);
    const role = await asAdmin(at).post('/api/v1/admin/roles')
      .send({ name: 'Event operator', permissionIds: grantIds });
    expect(role.status).toBe(201);
    expect(role.body.data.permissions).toHaveLength(3);

    const created = await asAdmin(at).post('/api/v1/admin/users')
      .send({ email: 'operator@checkmein.test', password: 'Operator#Pass1', roleId: role.body.data.id });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ email: 'operator@checkmein.test', role: { name: 'Event operator' } });
    expect(JSON.stringify(created.body)).not.toMatch(/passwordHash|password_hash|\$2[aby]\$/);
    expect((await asAdmin(at).post('/api/v1/admin/users')
      .send({ email: 'operator@checkmein.test', password: 'Other#Pass1', roleId: role.body.data.id })).status).toBe(409);
    expect((await asAdmin(at).get('/api/v1/admin/moderators')).status).toBe(404);

    const login = await api().post('/api/v1/auth/admin/login')
      .send({ email: 'operator@checkmein.test', password: 'Operator#Pass1' });
    expect(login.status).toBe(200);
    const userToken = login.body.data.token;
    expect(login.body.data.admin.role.name).toBe('Event operator');
    expect((await asAdmin(userToken).get('/api/v1/auth/admin/me')).body.data.permissions)
      .toContain('events:view');
    expect((await asAdmin(userToken).get('/api/v1/admin/events')).status).toBe(200);
    expect((await asAdmin(userToken).get('/api/v1/admin/counters')).status).toBe(403);

    const counterViewId = permissions.find((permission: { section: string; action: string }) =>
      permission.section === 'counters' && permission.action === 'view').id;
    await asAdmin(at).put(`/api/v1/admin/roles/${role.body.data.id}`)
      .send({ permissionIds: [...grantIds, counterViewId] });
    expect((await asAdmin(userToken).get('/api/v1/admin/counters')).status).toBe(200);

    expect((await asAdmin(at).put(`/api/v1/admin/users/${created.body.data.id}`)
      .send({ email: 'operator2@checkmein.test' })).status).toBe(200);
    expect((await asAdmin(at).delete(`/api/v1/admin/users/${created.body.data.id}`)).body.data.deleted).toBe(true);
    expect((await api().post('/api/v1/auth/admin/login')
      .send({ email: 'operator2@checkmein.test', password: 'Operator#Pass1' })).status).toBe(401);
  });

  it('prevents a role manager from granting permissions they do not have', async () => {
    const permissions = (await asAdmin(at).get('/api/v1/admin/permissions')).body.data;
    const rolePermission = permissions.find((permission: { section: string; action: string }) =>
      permission.section === 'roles' && permission.action === 'manage');
    const eventsPermission = permissions.find((permission: { section: string; action: string }) =>
      permission.section === 'events' && permission.action === 'view');
    const restrictedRole = await asAdmin(at).post('/api/v1/admin/roles')
      .send({ name: 'Role manager', permissionIds: [rolePermission.id] });
    const created = await asAdmin(at).post('/api/v1/admin/users')
      .send({ email: 'rolemanager@checkmein.test', password: 'RoleManager#1', roleId: restrictedRole.body.data.id });
    const login = await api().post('/api/v1/auth/admin/login')
      .send({ email: 'rolemanager@checkmein.test', password: 'RoleManager#1' });
    expect(login.status).toBe(200);
    expect((await asAdmin(login.body.data.token).post('/api/v1/admin/roles')
      .send({ name: 'Escalated role', permissionIds: [eventsPermission.id] })).status).toBe(403);
    expect(created.status).toBe(201);
  });
});

describe('event management', () => {
  it('creates, lists, updates and activates one event at a time', async () => {
    const listUrl = '/api/v1/admin/events';
    const initial = await asAdmin(at).get(listUrl);
    const firstId = initial.body.data[0].id;
    expect((await asAdmin(at).get(`${listUrl}/active`)).body.data).toBeNull();
    expect(initial.body.data[0]).toMatchObject({
      eventName: 'Tickmein Demo Event', eventDate: '2026-11-20', timezone: 'Asia/Kolkata', status: 'INACTIVE',
    });

    const created = await asAdmin(at).post(listUrl).send({ eventName: 'Product Launch', eventDate: '2025-03-10' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ eventName: 'Product Launch', eventDate: '2025-03-10', status: 'INACTIVE' });
    const secondId = created.body.data.id;
    expect((await asAdmin(at).get(`${listUrl}/${secondId}`)).body.data.id).toBe(secondId);

    const updated = await asAdmin(at).put(`${listUrl}/${secondId}`).send({ eventName: 'Updated Launch', eventDate: '2024-01-01' });
    expect(updated.body.data).toMatchObject({ eventName: 'Updated Launch', eventDate: '2024-01-01' });
    expect((await asAdmin(at).put(`${listUrl}/${secondId}`).send({ timezone: 'Mars/Olympus' })).status).toBe(422);
    expect((await asAdmin(at).put(`${listUrl}/${secondId}`).send({ eventDate: '2026-02-30' })).status).toBe(422);

    expect((await asAdmin(at).patch(`${listUrl}/${firstId}/status`).send({ status: 'ACTIVE' })).body.data.status).toBe('ACTIVE');
    expect((await asAdmin(at).patch(`${listUrl}/${secondId}/status`).send({ status: 'ACTIVE' })).body.data.status).toBe('ACTIVE');
    const afterSwitch = (await asAdmin(at).get(listUrl)).body.data;
    expect(afterSwitch.filter((event: { status: string }) => event.status === 'ACTIVE')).toHaveLength(1);
    expect(afterSwitch.find((event: { id: string }) => event.id === firstId).status).toBe('INACTIVE');
    expect((await asAdmin(at).get(`${listUrl}/active`)).body.data.id).toBe(secondId);

    await Promise.all([
      asAdmin(at).patch(`${listUrl}/${firstId}/status`).send({ status: 'ACTIVE' }),
      asAdmin(at).patch(`${listUrl}/${secondId}/status`).send({ status: 'ACTIVE' }),
    ]);
    const activeEvents = (await asAdmin(at).get(listUrl)).body.data
      .filter((event: { status: string }) => event.status === 'ACTIVE');
    expect(activeEvents).toHaveLength(1);
    expect((await asAdmin(at).patch(`${listUrl}/${activeEvents[0].id}/status`).send({ status: 'INACTIVE' })).body.data.status).toBe('INACTIVE');
    expect((await asAdmin(at).patch(`${listUrl}/${secondId}/status`).send({ status: 'MAYBE' })).status).toBe(422);
  });
});

describe('platform, security and structural guarantees', () => {
  it('health endpoints respond; unknown routes use the standard error shape; bad JSON is a 400', async () => {
    expect((await api().get('/api/v1/health')).body.data.database).toBe('up');
    expect((await api().get('/health')).status).toBe(200);
    const nf = await api().get('/api/v1/nope');
    expect(nf.status).toBe(404);
    expect(nf.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    const bad = await api().post('/api/v1/auth/admin/login').set('Content-Type', 'application/json').send('{bad json');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
  });

  it('error responses never leak stack traces or database details', async () => {
    const r = await api().get('/api/v1/admin/attendees/%00').set('Authorization', `Bearer ${at}`);
    expect(JSON.stringify(r.body)).not.toMatch(/at .*\.ts|node_modules|select .* from|pg_/i);
  });

  it('sets security headers and honours the CORS allowlist', async () => {
    const root = await api().get('/');
    expect(root.body).toMatchObject({ success: true, data: { service: 'tickmein-backend', status: 'ok', health: '/api/v1/health' } });
    const ok = await api().get('/health').set('Origin', 'http://localhost:5173');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    const preflight = await api().options('/api/v1/health')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(preflight.headers['access-control-allow-methods']).toContain('POST');
    expect(preflight.headers['access-control-allow-headers']).toContain('Authorization');
    const bad = await api().get('/health').set('Origin', 'https://evil.example');
    expect(bad.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('has NO attendance-status column or PRESENT/ABSENT logic anywhere', async () => {
    const cols = (await db.execute(sql`select column_name from information_schema.columns where table_schema='public' and table_name='attendees'`)).rows.map((r) => String(r.column_name));
    expect(cols.sort()).toEqual(['archived_at', 'company', 'contact_no', 'created_at', 'custom_values', 'email', 'event_id', 'id', 'meal_preference', 'name', 'order_id', 'registration_type', 'scan_id', 'updated_at']);
    const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    for (const f of walk(path.resolve(__dirname, '../src'))) {
      expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/\bPRESENT\b|\bABSENT\b|attendance_status|attendanceStatus/);
    }
  });

  it('allows at most one active event and has the required tables; no admins/staff/operators tables', async () => {
    const t = (await db.execute(sql`select table_name from information_schema.tables where table_schema='public'`)).rows.map((r) => String(r.table_name));
    for (const need of ['attendees', 'counters', 'counter_sessions', 'events', 'entries', 'checkin_attempts']) expect(t).toContain(need);
    for (const banned of ['admins', 'staff', 'operators']) expect(t).not.toContain(banned);
    const idx = (await db.execute(sql`select indexdef from pg_indexes where tablename='events'`)).rows.map((r) => String(r.indexdef));
    expect(idx.some((d) => /UNIQUE/.test(d) && /status/.test(d) && /ACTIVE/.test(d))).toBe(true);
  });

  it('is Vercel-ready: api/index.ts exports the Express app and never calls listen()', async () => {
    const mod = await import('../api/index');
    expect(typeof mod.default).toBe('function');
    expect(typeof (mod.default as unknown as { handle: unknown }).handle).toBe('function');
    const entry = fs.readFileSync(path.resolve(__dirname, '../api/index.ts'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../src/app.ts'), 'utf8');
    expect(entry).not.toMatch(/\.listen\(/);
    expect(appSrc).not.toMatch(/\.listen\(/);
    const vercel = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../vercel.json'), 'utf8'));
    expect(vercel.rewrites[0]).toEqual({ source: '/api/(.*)', destination: '/api/index' });
  });
});
