/**
 * Generates the Tickmein Postman collection and matching environment file.
 *   npm run postman
 * Every route in src/routes is covered. Login requests store tokens in collection variables automatically.
 */
import fs from 'node:fs';
import path from 'node:path';

type Auth = 'admin' | 'adminUser' | 'counter' | null;
interface Req {
  name: string; method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; auth?: Auth; desc?: string;
  query?: [string, string, boolean?][]; // [key, value, disabled?]
  body?: unknown; file?: boolean; expect?: number | number[]; test?: string[]; pre?: string[];
}
const lines = (a: string[]) => a;
const bearer = (v: string) => ({ type: 'bearer', bearer: [{ key: 'token', value: v, type: 'string' }] });

function item(r: Req) {
  const status = Array.isArray(r.expect) ? r.expect : [r.expect ?? 200];
  const test = [
    `pm.test('Status is ${status.join(' or ')}', function () { pm.expect([${status.join(', ')}]).to.include(pm.response.code); });`,
    ...(r.test ?? []),
  ];
  const parts = r.path.split('/').filter(Boolean);
  const header = [{ key: 'Accept', value: 'application/json' }];
  const request: Record<string, unknown> = {
    method: r.method,
    header: r.body !== undefined ? [...header, { key: 'Content-Type', value: 'application/json' }] : header,
    url: {
      raw: `{{baseUrl}}/${parts.join('/')}${r.query?.length ? '?' + r.query.filter((q) => !q[2]).map(([k, v]) => `${k}=${v}`).join('&') : ''}`,
      host: ['{{baseUrl}}'], path: parts,
      ...(r.query?.length ? { query: r.query.map(([key, value, disabled]) => ({ key, value, ...(disabled ? { disabled: true } : {}) })) } : {}),
    },
    auth: r.auth === 'admin' ? bearer('{{adminToken}}')
      : r.auth === 'adminUser' ? bearer('{{userAdminToken}}')
        : r.auth === 'counter' ? bearer('{{counterToken}}') : { type: 'noauth' },
    ...(r.desc ? { description: r.desc } : {}),
  };
  if (r.body !== undefined) request.body = { mode: 'raw', raw: JSON.stringify(r.body, null, 2), options: { raw: { language: 'json' } } };
  if (r.file) request.body = { mode: 'formdata', formdata: [{ key: 'file', type: 'file', src: [] }] };
  return {
    name: r.name,
    event: [
      ...(r.pre ? [{ listen: 'prerequest', script: { type: 'text/javascript', exec: lines(r.pre) } }] : []),
      { listen: 'test', script: { type: 'text/javascript', exec: lines(test) } },
    ],
    request,
  };
}
const folder = (name: string, description: string, items: Req[]) => ({ name, description, item: items.map(item) });
const setVar = (k: string, expr: string) => `pm.collectionVariables.set('${k}', ${expr});`;
const json = 'const body = pm.response.json();';

const collection = {
  info: {
    name: 'Tickmein Backend',
    description: [
      'Complete API collection for the Tickmein backend.',
      '',
      'Quick start: 1) set `baseUrl` 2) run **Auth / Admin login** 3) run **Admin / Events / Create event** and **Activate event** 4) run **Auth / Counter login** 5) **Counter operations / List attendees** 6) **Create check-in**.',
      'Tokens, ids and idempotency keys are stored in collection variables by the test scripts.',
      'The event date is informational. Check-ins are accepted whenever an event is active.',
    ].join('\n'),
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [
    { key: 'baseUrl', value: 'http://localhost:3000' },
    { key: 'adminEmail', value: 'admin@checkmein.test' },
    { key: 'adminPassword', value: 'change-me' },
    { key: 'counterLoginId', value: 'COUNTER_LOGIN_01' },
    { key: 'counterPassword', value: 'paste-seeded-password' },
    { key: 'orderId', value: 'EVENT-00001' },
    { key: 'scanId', value: '' },
    { key: 'generatedOrderId', value: '' },
    { key: 'adminToken', value: '' }, { key: 'counterToken', value: '' },
    { key: 'counterUuid', value: '' }, { key: 'attendeeId', value: '' }, { key: 'eventId', value: '' }, { key: 'secondEventId', value: '' }, { key: 'importId', value: '' },
    { key: 'dynamicAttendeeId', value: '' }, { key: 'dynamicImportId', value: '' }, { key: 'attendeeFieldId', value: '' },
    { key: 'idempotencyKey', value: '' }, { key: 'lastIdempotencyKey', value: '' }, { key: 'attemptId', value: '' },
    { key: 'attendeeViewPermissionId', value: '' }, { key: 'accessRoleId', value: '' },
    { key: 'accessUserId', value: '' }, { key: 'userAdminToken', value: '' },
    { key: 'mailCampaignId', value: '' }, { key: 'mailRecipientId', value: '' },
  ],
  item: [
    folder('Health', 'Unauthenticated liveness checks.', [
      { name: 'Service root', method: 'GET', path: '', auth: null },
      { name: 'Health (root)', method: 'GET', path: 'health', auth: null },
      { name: 'Health (API, checks DB)', method: 'GET', path: 'api/v1/health', auth: null, test: [json, "pm.test('database is up', () => pm.expect(body.data.database).to.eql('up'));"] },
    ]),

    folder('Auth', 'Owner/admin-user and counter (DB-backed session) authentication.', [
      { name: 'Admin login', method: 'POST', path: 'api/v1/auth/admin/login', auth: null,
        body: { email: '{{adminEmail}}', password: '{{adminPassword}}' },
        test: [json, setVar('adminToken', 'body.data.token')] },
      { name: 'Admin me', method: 'GET', path: 'api/v1/auth/admin/me', auth: 'admin' },
      { name: 'Counter login', method: 'POST', path: 'api/v1/auth/counter/login', auth: null,
        desc: 'Creates a DB-backed session and sets live_status ACTIVE. 409 SESSION_ALREADY_ACTIVE if the counter already has a live session (log out or revoke it first).',
        body: { loginId: '{{counterLoginId}}', password: '{{counterPassword}}' }, expect: [200],
        test: [json, setVar('counterToken', 'body.data.token'), "pm.test('has session expiry', () => pm.expect(body.data.session.expiresAt).to.be.a('string'));"] },
      { name: 'Counter me', method: 'GET', path: 'api/v1/auth/counter/me', auth: 'counter' },
    ]),

    folder('Admin / Access control', 'Permission catalog, configurable roles, and role-assigned admin users.', [
      { name: 'List permissions', method: 'GET', path: 'api/v1/admin/permissions', auth: 'admin',
        test: [json, "const p = body.data.find((x) => x.section === 'attendees' && x.action === 'view'); pm.collectionVariables.set('attendeeViewPermissionId', p.id);"] },
      { name: 'List roles', method: 'GET', path: 'api/v1/admin/roles', auth: 'admin' },
      { name: 'Create role', method: 'POST', path: 'api/v1/admin/roles', auth: 'admin', expect: [201],
        body: { name: 'Postman Test Role', description: 'Role used by the API collection', permissionIds: ['{{attendeeViewPermissionId}}'] },
        test: [json, setVar('accessRoleId', 'body.data.id')] },
      { name: 'Get role', method: 'GET', path: 'api/v1/admin/roles/{{accessRoleId}}', auth: 'admin' },
      { name: 'Update role', method: 'PUT', path: 'api/v1/admin/roles/{{accessRoleId}}', auth: 'admin',
        body: { description: 'Updated by the API collection', permissionIds: ['{{attendeeViewPermissionId}}'] } },
      { name: 'List admin users', method: 'GET', path: 'api/v1/admin/users', auth: 'admin' },
      { name: 'Create admin user', method: 'POST', path: 'api/v1/admin/users', auth: 'admin', expect: [201],
        body: { email: 'postman-admin@checkmein.test', password: 'Postman#Admin1', roleId: '{{accessRoleId}}' },
        test: [json, setVar('accessUserId', 'body.data.id')] },
      { name: 'Admin user login', method: 'POST', path: 'api/v1/auth/admin/login', auth: null,
        body: { email: 'postman-admin@checkmein.test', password: 'Postman#Admin1' },
        test: [json, setVar('userAdminToken', 'body.data.token')] },
      { name: 'Admin user me', method: 'GET', path: 'api/v1/auth/admin/me', auth: 'adminUser' },
      { name: 'Update admin user', method: 'PUT', path: 'api/v1/admin/users/{{accessUserId}}', auth: 'admin',
        body: { email: 'postman-admin-updated@checkmein.test' } },
      { name: 'Delete admin user', method: 'DELETE', path: 'api/v1/admin/users/{{accessUserId}}', auth: 'admin' },
      { name: 'Delete role', method: 'DELETE', path: 'api/v1/admin/roles/{{accessRoleId}}', auth: 'admin' },
    ]),

    folder('Admin / Events', 'Create and manage multiple events. Activating an event deactivates the currently active event.', [
      { name: 'List events', method: 'GET', path: 'api/v1/admin/events', auth: 'admin',
        test: [json, "if (body.data.length) " + setVar('eventId', 'body.data[0].id')] },
      { name: 'Create event', method: 'POST', path: 'api/v1/admin/events', auth: 'admin', expect: [201],
        body: { eventName: 'Product Launch', eventDate: '2026-11-20', timezone: 'Asia/Kolkata' },
        test: [json, setVar('secondEventId', 'body.data.id')],
        desc: 'New events start INACTIVE. eventDate is informational and does not limit check-in availability.' },
      { name: 'Get event', method: 'GET', path: 'api/v1/admin/events/{{secondEventId}}', auth: 'admin' },
      { name: 'Get active event', method: 'GET', path: 'api/v1/admin/events/active', auth: 'admin' },
      { name: 'Update event', method: 'PUT', path: 'api/v1/admin/events/{{secondEventId}}', auth: 'admin',
        body: { eventName: 'Updated Product Launch', eventDate: '2026-11-20', timezone: 'Asia/Kolkata' } },
      { name: 'Deactivate event', method: 'PATCH', path: 'api/v1/admin/events/{{secondEventId}}/status', auth: 'admin', body: { status: 'INACTIVE' },
        desc: 'Takes effect atomically: no scan can be accepted after this returns.' },
      { name: 'Activate event', method: 'PATCH', path: 'api/v1/admin/events/{{secondEventId}}/status', auth: 'admin', body: { status: 'ACTIVE' },
        desc: 'Automatically deactivates any other active event.' },
      { name: 'Activate primary event', method: 'PATCH', path: 'api/v1/admin/events/{{eventId}}/status', auth: 'admin', body: { status: 'ACTIVE' },
        desc: 'Activates the primary event served by counters.' },
    ]),

    folder('Counter operations', 'Used by the Android check-in devices. Counter identity always comes from the session token.', [
      { name: 'Counters me', method: 'GET', path: 'api/v1/counters/me', auth: 'counter' },
      { name: 'List attendees for scanning', method: 'GET', path: 'api/v1/checkins/attendees', auth: 'counter',
        test: [json, `const attendee = body.data.find((item) => item.orderId === pm.collectionVariables.get('orderId')); if (attendee) ${setVar('scanId', 'attendee.scanId')}`] },
      { name: 'Create check-in', method: 'POST', path: 'api/v1/checkins', auth: 'counter', expect: [201, 200],
        desc: '201 = new entry. Rejections: 404 INVALID_CODE, 403 EVENT_INACTIVE / COUNTER_DISABLED, 401 COUNTER_INACTIVE / UNAUTHORIZED. A NEW idempotency key is generated for every send.',
        pre: [setVar('idempotencyKey', "pm.variables.replaceIn('{{$guid}}')"), setVar('lastIdempotencyKey', "pm.collectionVariables.get('idempotencyKey')")],
        body: { scanId: '{{scanId}}', idempotencyKey: '{{idempotencyKey}}' },
        test: [json, "pm.test('no attendance status fields', () => pm.expect(JSON.stringify(body)).to.not.match(/PRESENT|ABSENT/));"] },
      { name: 'Retry last check-in (same idempotency key)', method: 'POST', path: 'api/v1/checkins', auth: 'counter', expect: [200],
        desc: 'Re-sends the previous request with the SAME key: returns the original entry (data.replayed = true) and creates nothing new.',
        body: { scanId: '{{scanId}}', idempotencyKey: '{{lastIdempotencyKey}}' },
        test: [json, "pm.test('replayed', () => pm.expect(body.data.replayed).to.eql(true));"] },
      { name: 'Check-in with invalid Scan ID', method: 'POST', path: 'api/v1/checkins', auth: 'counter', expect: [404, 403],
        pre: [setVar('idempotencyKey', "pm.variables.replaceIn('{{$guid}}')")],
        body: { scanId: 'DOES-NOT-EXIST', idempotencyKey: '{{idempotencyKey}}' } },
      { name: 'Manual check-in fallback', method: 'POST', path: 'api/v1/checkins/manual', auth: 'counter', expect: [201, 404],
        body: { eventId: '{{eventId}}', scanId: '{{scanId}}', idempotencyKey: 'manual-{{$guid}}' },
        desc: 'Staff-assisted fallback. Uses the same Scan ID and check-in validations as normal scanning.' },
      { name: 'Check-in history (this counter)', method: 'GET', path: 'api/v1/checkins/history', auth: 'counter',
        query: [['page', '1'], ['pageSize', '25'], ['sortOrder', 'desc']] },
      { name: 'Last accepted check-in', method: 'GET', path: 'api/v1/checkins/last-accepted', auth: 'counter' },
      { name: 'Counter logout', method: 'POST', path: 'api/v1/auth/counter/logout', auth: 'counter',
        desc: 'Revokes the current session, sets logout_at and live_status INACTIVE (if no other valid session).' },
    ]),

    folder('Admin / Counters', 'Counter CRUD, credentials, enable/disable and session control. Password hashes are never returned.', [
      { name: 'List counters', method: 'GET', path: 'api/v1/admin/counters', auth: 'admin',
        query: [['page', '1'], ['pageSize', '50'], ['q', '', true], ['isEnabled', 'true', true], ['liveStatus', 'ACTIVE', true], ['sortBy', 'counterId'], ['sortOrder', 'asc']],
        test: [json, "if (body.data.items.length) " + setVar('counterUuid', 'body.data.items[0].id'), "pm.test('summary present', () => pm.expect(body.data.summary).to.have.property('active'));"] },
      { name: 'Create counter', method: 'POST', path: 'api/v1/admin/counters', auth: 'admin', expect: [201, 409],
        body: { eventId: '{{eventId}}', counterId: 'COUNTER_21', loginId: 'COUNTER_LOGIN_21', password: 'Str0ng-Initial-Pass', assignedOperator: 'Operator 21', isEnabled: true, allowMultipleSessions: false },
        test: [json, "if (body.data && body.data.id) " + setVar('counterUuid', 'body.data.id')] },
      { name: 'Get counter', method: 'GET', path: 'api/v1/admin/counters/{{counterUuid}}', auth: 'admin' },
      { name: 'Update counter', method: 'PUT', path: 'api/v1/admin/counters/{{counterUuid}}', auth: 'admin',
        body: { assignedOperator: 'New Operator Name', allowMultipleSessions: false } },
      { name: 'Disable counter (revokes sessions)', method: 'PATCH', path: 'api/v1/admin/counters/{{counterUuid}}/status', auth: 'admin', body: { isEnabled: false } },
      { name: 'Enable counter', method: 'PATCH', path: 'api/v1/admin/counters/{{counterUuid}}/status', auth: 'admin', body: { isEnabled: true } },
      { name: 'Reset password', method: 'POST', path: 'api/v1/admin/counters/{{counterUuid}}/reset-password', auth: 'admin', body: { password: 'N3w-Counter-Password' },
        desc: 'Sets the password provided by the administrator and revokes active sessions.' },
      { name: 'Counter activity (sessions, entries, attempts)', method: 'GET', path: 'api/v1/admin/counters/{{counterUuid}}/activity', auth: 'admin',
        query: [['type', 'all'], ['page', '1'], ['pageSize', '25']] },
    ]),

    folder('Admin / Event attendees', 'Event-scoped dynamic attendee configuration, Order IDs, fields, imports, export and audit history.', [
      { name: 'Get attendee configuration', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendee-config', auth: 'admin' },
      { name: 'Update attendee configuration', method: 'PUT', path: 'api/v1/admin/events/{{eventId}}/attendee-config', auth: 'admin',
        body: { orderIdConfig: { preset: 'random_alphanumeric', method: 'random', length: 8, uppercase: true, lowercase: false, numbers: true, specialCharacters: false, specialCharacterSet: '-_', prefix: '', separator: '' }, codeFormat: 'BARCODE' } },
      { name: 'List active attendee fields', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendee-fields', auth: 'admin' },
      { name: 'Create attendee field', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/attendee-fields', auth: 'admin', expect: 201,
        body: { fieldKey: 'postman_note', fieldName: 'Postman note', dataType: 'STRING', isRequired: false, excelAliases: ['Postman note'], displayOrder: 1 },
        test: [json, setVar('attendeeFieldId', 'body.data.id')] },
      { name: 'Update attendee field', method: 'PATCH', path: 'api/v1/admin/events/{{eventId}}/attendee-fields/{{attendeeFieldId}}', auth: 'admin',
        body: { fieldName: 'Postman note updated', excelAliases: ['Postman note', 'Test note'] } },
      { name: 'Reorder attendee fields', method: 'PUT', path: 'api/v1/admin/events/{{eventId}}/attendee-fields/order', auth: 'admin',
        body: { fieldKeys: ['postman_note'] } },
      { name: 'Generate reserved Order ID', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/order-ids/generate', auth: 'admin', expect: 201,
        body: { count: 1 }, test: [json, setVar('generatedOrderId', 'body.data.orderIds[0]')] },
      { name: 'Void reserved Order ID', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/order-ids/{{generatedOrderId}}/void', auth: 'admin' },
      { name: 'Create dynamic attendee', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/attendees', auth: 'admin', expect: 201,
        body: { orderId: 'EVENT-DYN-001', name: 'Dynamic Test Attendee', customValues: { postman_note: 'Created from Postman' } },
        test: [json, setVar('dynamicAttendeeId', 'body.data.id')] },
      { name: 'List event attendees', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendees', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25'], ['includeArchived', 'false'], ['sortBy', 'createdAt'], ['sortOrder', 'desc']] },
      { name: 'Filter event attendees by dynamic fields', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendees', auth: 'admin',
        query: [['fieldFilters', '{"postman_note":"Created from Postman"}'], ['sortField', 'postman_note'], ['sortOrder', 'asc']] },
      { name: 'Get dynamic attendee', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendees/{{dynamicAttendeeId}}', auth: 'admin' },
      { name: 'Update dynamic attendee', method: 'PUT', path: 'api/v1/admin/events/{{eventId}}/attendees/{{dynamicAttendeeId}}', auth: 'admin',
        body: { customValues: { postman_note: 'Updated from Postman' } } },
      { name: 'Dynamic attendee activity', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendees/{{dynamicAttendeeId}}/activity', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25']] },
      { name: 'Import: preview event attendees', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/attendees/import/preview', auth: 'admin', file: true,
        desc: 'XLSX/CSV preview for the selected event. Nothing is inserted until confirmation.',
        test: [json, setVar('dynamicImportId', 'body.data.importId')] },
      { name: 'Import: confirm event attendees', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/attendees/import/confirm', auth: 'admin',
        body: { importId: '{{dynamicImportId}}', confirm: true } },
      { name: 'Event attendee import history', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendees/import/history', auth: 'admin' },
      { name: 'Export event attendees (dynamic fields)', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/attendees/export', auth: 'admin',
        query: [['includeArchivedAttendees', 'false'], ['includeArchivedFields', 'false']] },
      { name: 'Event attendee audit history', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/audit', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25']] },
      { name: 'Archive attendee field', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/attendee-fields/{{attendeeFieldId}}/archive', auth: 'admin' },
      { name: 'Archive dynamic attendee', method: 'DELETE', path: 'api/v1/admin/events/{{eventId}}/attendees/{{dynamicAttendeeId}}', auth: 'admin' },
      { name: 'Restore dynamic attendee', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/attendees/{{dynamicAttendeeId}}/restore', auth: 'admin' },
      { name: 'Restore archived attendee field', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/attendee-fields/{{attendeeFieldId}}/restore', auth: 'admin' },
    ]),

    folder('Admin / Legacy attendees (deprecated)', 'Compatibility-only static attendee routes. Responses include Deprecation: true; new clients must use Admin / Event attendees.', [
      { name: 'List attendees (search + pagination)', method: 'GET', path: 'api/v1/admin/attendees', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25'], ['q', '', true], ['orderId', '', true], ['name', '', true], ['contactNo', '', true], ['registrationType', '', true], ['sortBy', 'createdAt'], ['sortOrder', 'desc']],
        test: [json, "if (body.data.items.length) " + setVar('attendeeId', 'body.data.items[0].id')] },
      { name: 'Create attendee', method: 'POST', path: 'api/v1/admin/attendees', auth: 'admin', expect: [201, 409],
        body: { orderId: 'EVENT-90001', name: 'Test Attendee', company: 'Example Co', contactNo: '0987654321', registrationType: 'VIP', email: 'test@example.com', mealPreference: 'VEG' },
        test: [json, "if (body.data && body.data.id) " + setVar('attendeeId', 'body.data.id')] },
      { name: 'Get attendee (details + entry stats)', method: 'GET', path: 'api/v1/admin/attendees/{{attendeeId}}', auth: 'admin' },
      { name: 'Update attendee', method: 'PUT', path: 'api/v1/admin/attendees/{{attendeeId}}', auth: 'admin', body: { company: 'Updated Co', contactNo: null } },
      { name: 'Attendee activity (entry history + rejected attempts)', method: 'GET', path: 'api/v1/admin/attendees/{{attendeeId}}/activity', auth: 'admin', query: [['page', '1'], ['pageSize', '25']] },
      { name: 'Delete attendee', method: 'DELETE', path: 'api/v1/admin/attendees/{{attendeeId}}', auth: 'admin', expect: [200],
        desc: 'Soft-deletes (archives) the attendee while preserving historical audit/check-in records.' },
      { name: 'Import: preview (upload .xlsx)', method: 'POST', path: 'api/v1/admin/attendees/import/preview', auth: 'admin', file: true,
        desc: 'Select an .xlsx in the "file" field. Columns: Order ID | Name | Company | Contact No. | Registration Type | Email Id | Meal Preference (Veg or Non-Veg; others ignored). Nothing is inserted.',
        test: [json, "if (body.data && body.data.importId) " + setVar('importId', 'body.data.importId')] },
      { name: 'Import: confirm', method: 'POST', path: 'api/v1/admin/attendees/import/confirm', auth: 'admin',
        body: { importId: '{{importId}}', confirm: true },
        desc: 'Idempotent: confirming the same importId again returns the stored result (alreadyConfirmed = true) without inserting anything.' },
      { name: 'Export attendees (legacy static export)', method: 'GET', path: 'api/v1/admin/export/attendees', auth: 'admin',
        desc: 'Deprecated global static export. Use Admin / Event attendees / Export event attendees for an event-scoped dynamic export.' },
    ]),

    folder('Reports', 'All values are computed from entries and check-in attempts. Add format=csv or format=xlsx to export.', [
      { name: 'Summary (dashboard)', method: 'GET', path: 'api/v1/reports/summary', auth: 'admin', query: [['eventId', '', true]] },
      { name: 'Entries (filters)', method: 'GET', path: 'api/v1/reports/entries', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25'], ['eventId', '', true], ['counterId', '', true], ['operator', '', true], ['orderId', '', true], ['from', '2026-11-20', true], ['to', '2026-11-21', true], ['sortBy', 'scannedAt'], ['sortOrder', 'desc'], ['format', 'json']] },
      { name: 'Entries export (CSV)', method: 'GET', path: 'api/v1/reports/entries', auth: 'admin', query: [['format', 'csv']] },
      { name: 'Entries export (Excel)', method: 'GET', path: 'api/v1/reports/entries', auth: 'admin', query: [['format', 'xlsx']] },
      { name: 'Attempts (accepted + rejected)', method: 'GET', path: 'api/v1/reports/attempts', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25'], ['result', 'REJECTED', true], ['status', 'INVALID_CODE', true], ['eventId', '', true], ['counterId', '', true], ['operator', '', true], ['orderId', '', true], ['from', '', true], ['to', '', true]],
        test: [json, "const acc = body.data.items.find((x) => x.status === 'ACCEPTED'); if (acc) " + setVar('attemptId', 'acc.attemptId')] },
      { name: 'Mark attempt not permitted', method: 'PATCH', path: 'api/v1/reports/attempts/{{attemptId}}/status', auth: 'admin',
        body: { status: 'NOT_PERMITTED', rejectionReason: 'Manual review failed' } },
      { name: 'Restore attempt as accepted', method: 'PATCH', path: 'api/v1/reports/attempts/{{attemptId}}/status', auth: 'admin',
        body: { status: 'ACCEPTED' } },
      { name: 'Rejected attempts report', method: 'GET', path: 'api/v1/reports/attempts', auth: 'admin', query: [['result', 'REJECTED']] },
      { name: 'Attempts export (Excel)', method: 'GET', path: 'api/v1/reports/attempts', auth: 'admin', query: [['format', 'xlsx']] },
      { name: 'Consolidated per-attendee report', method: 'GET', path: 'api/v1/reports/consolidated', auth: 'admin', query: [['sortBy', 'orderId'], ['sortOrder', 'asc'], ['format', 'json']] },
      { name: 'Consolidated export (CSV)', method: 'GET', path: 'api/v1/reports/consolidated', auth: 'admin', query: [['format', 'csv']] },
      { name: 'Counter-wise report', method: 'GET', path: 'api/v1/reports/counters', auth: 'admin', query: [['eventId', '', true], ['format', 'json']] },
      { name: 'Operator-wise report', method: 'GET', path: 'api/v1/reports/operators', auth: 'admin', query: [['eventId', '', true], ['format', 'json']] },
      { name: 'Recent activity', method: 'GET', path: 'api/v1/reports/recent', auth: 'admin', query: [['limit', '25']] },
    ]),

    folder('Admin / Event mail', 'Persistent bulk email campaigns with Inngest durable background execution, transactional outbox, QR/barcode PNG attachments, and PostgreSQL-backed quota/rate limits.', [
      { name: 'Check mail readiness', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/mail/readiness', auth: 'admin' },
      { name: 'List mail template variables', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/mail/variables', auth: 'admin' },
      { name: 'Preview mail template', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/preview', auth: 'admin',
        body: { subject: 'Your Event Pass', htmlBody: '<p>Hello attendee, your pass is attached.</p>' } },
      { name: 'Send test email', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/test', auth: 'admin', expect: [200, 503],
        body: { toEmail: 'test-recipient@example.com', subject: 'Test Pass', htmlBody: '<p>Test email body.</p>' } },
      { name: 'Dispatch pending mail outbox', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/outbox/dispatch', auth: 'admin' },
      { name: 'Create email campaign', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns', auth: 'admin', expect: [201],
        body: { name: 'Postman Mail Campaign', subject: 'Welcome to the Event', htmlBody: '<p>Welcome! Your pass is attached.</p>', audience: { mode: 'ALL' }, confirmExcludeInvalid: true },
        test: [json, setVar('mailCampaignId', 'body.data.id')] },
      { name: 'Update email campaign', method: 'PUT', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}', auth: 'admin', expect: [200, 409],
        body: { name: 'Postman Mail Campaign (Updated)' } },
      { name: 'List email campaigns', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25']] },
      { name: 'Get email campaign', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}', auth: 'admin' },
      { name: 'Get email campaign progress', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/progress', auth: 'admin' },
      { name: 'List campaign recipients', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/recipients', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25']],
        test: [json, "if (body.data.items.length) " + setVar('mailRecipientId', 'body.data.items[0].id')] },
      { name: 'Get campaign recipient details', method: 'GET', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/recipients/{{mailRecipientId}}', auth: 'admin' },
      { name: 'Resolve UNKNOWN campaign recipient', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/recipients/{{mailRecipientId}}/resolve', auth: 'admin', expect: [200, 409],
        body: { resolution: 'MARK_SENT', note: 'Verified manually' } },
      { name: 'Start email campaign', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/start', auth: 'admin', expect: [200, 409, 503] },
      { name: 'Process campaign batch', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/process', auth: 'admin', expect: [200, 409, 503],
        body: { batchSize: 10 } },
      { name: 'Pause email campaign', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/pause', auth: 'admin', expect: [200, 409] },
      { name: 'Resume email campaign', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/resume', auth: 'admin', expect: [200, 409, 503] },
      { name: 'Retry failed recipients', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/retry', auth: 'admin', expect: [200, 409],
        body: { includePermanent: false, autoStart: false } },
      { name: 'Reconcile campaign state', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/reconcile', auth: 'admin' },
      { name: 'Cancel email campaign', method: 'POST', path: 'api/v1/admin/events/{{eventId}}/mail/campaigns/{{mailCampaignId}}/cancel', auth: 'admin', expect: [200, 409] },
    ]),
  ],
};

const environment = {
  id: 'tickmein-local', name: 'Tickmein Local', _postman_variable_scope: 'environment',
  values: [
    { key: 'baseUrl', value: 'http://localhost:3000', type: 'default', enabled: true },
    { key: 'adminEmail', value: 'admin@checkmein.test', type: 'default', enabled: true },
    { key: 'adminPassword', value: '', type: 'secret', enabled: true },
    { key: 'counterLoginId', value: 'COUNTER_LOGIN_01', type: 'default', enabled: true },
    { key: 'counterPassword', value: '', type: 'secret', enabled: true },
  ],
};

const dir = path.resolve(__dirname, '../postman');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'Tickmein-Backend.postman_collection.json'), JSON.stringify(collection, null, 2) + '\n');
fs.writeFileSync(path.join(dir, 'Tickmein-Local.postman_environment.json'), JSON.stringify(environment, null, 2) + '\n');
const count = collection.item.reduce((n, f) => n + f.item.length, 0);
console.log(`Wrote Postman collection (${collection.item.length} folders, ${count} requests) and environment to ${dir}`);
