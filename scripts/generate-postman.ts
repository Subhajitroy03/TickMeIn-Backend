/**
 * Generates postman/KRATU-Backend.postman_collection.json and the matching environment file.
 *   npm run postman
 * Every route in src/routes is covered. Login requests store tokens in collection variables automatically.
 */
import fs from 'node:fs';
import path from 'node:path';

type Auth = 'admin' | 'counter' | null;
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
    auth: r.auth === 'admin' ? bearer('{{adminToken}}') : r.auth === 'counter' ? bearer('{{counterToken}}') : { type: 'noauth' },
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
    name: 'KRATU Event Check-in Backend',
    description: [
      'Complete API collection for the KRATU check-in backend.',
      '',
      'Quick start: 1) set `baseUrl` 2) run **Auth / Admin login** 3) run **Auth / Counter login** (needs a seeded counter) 4) **Admin / Event / Activate event** 5) **Counter operations / Create check-in**.',
      'Tokens, ids and idempotency keys are stored in collection variables by the test scripts.',
      'Check-ins are only accepted on the configured event dates (Asia/Kolkata). To rehearse earlier, temporarily change the dates with **Admin / Event / Update event**.',
    ].join('\n'),
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [
    { key: 'baseUrl', value: 'http://localhost:3000' },
    { key: 'adminEmail', value: 'admin@kratu.test' },
    { key: 'adminPassword', value: 'change-me' },
    { key: 'counterLoginId', value: 'COUNTER_LOGIN_01' },
    { key: 'counterPassword', value: 'paste-seeded-password' },
    { key: 'orderId', value: 'KRATU-00001' },
    { key: 'adminToken', value: '' }, { key: 'counterToken', value: '' },
    { key: 'counterUuid', value: '' }, { key: 'attendeeId', value: '' }, { key: 'importId', value: '' },
    { key: 'idempotencyKey', value: '' }, { key: 'lastIdempotencyKey', value: '' },
  ],
  item: [
    folder('Health', 'Unauthenticated liveness checks.', [
      { name: 'Health (root)', method: 'GET', path: 'health', auth: null },
      { name: 'Health (API, checks DB)', method: 'GET', path: 'api/v1/health', auth: null, test: [json, "pm.test('database is up', () => pm.expect(body.data.database).to.eql('up'));"] },
    ]),

    folder('Auth', 'Admin (env-configured) and counter (DB-backed session) authentication.', [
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

    folder('Admin / Event', 'Single KRATU event record. Starts INACTIVE; scans are rejected until activated.', [
      { name: 'Create event', method: 'POST', path: 'api/v1/admin/event', auth: 'admin', expect: [201, 409],
        body: { eventName: 'KRATU', day1Date: '2026-11-20', day2Date: '2026-11-21', timezone: 'Asia/Kolkata' },
        desc: 'Creates the event when the events table is empty. New events start INACTIVE. 409 EVENT_ALREADY_EXISTS if an event already exists.' },
      { name: 'Get event', method: 'GET', path: 'api/v1/admin/event', auth: 'admin' },
      { name: 'Update event', method: 'PUT', path: 'api/v1/admin/event', auth: 'admin',
        body: { eventName: 'KRATU', day1Date: '2026-11-20', day2Date: '2026-11-21', timezone: 'Asia/Kolkata' } },
      { name: 'Deactivate event', method: 'PATCH', path: 'api/v1/admin/event/status', auth: 'admin', body: { status: 'INACTIVE' },
        desc: 'Takes effect atomically: no scan can be accepted after this returns.' },
      { name: 'Activate event', method: 'PATCH', path: 'api/v1/admin/event/status', auth: 'admin', body: { status: 'ACTIVE' } },
    ]),

    folder('Counter operations', 'Used by the Android check-in devices. Counter identity always comes from the session token.', [
      { name: 'Counters me', method: 'GET', path: 'api/v1/counters/me', auth: 'counter' },
      { name: 'Create check-in', method: 'POST', path: 'api/v1/checkins', auth: 'counter', expect: [201, 200],
        desc: '201 = new entry. Rejections: 404 INVALID_CODE, 403 EVENT_INACTIVE / EVENT_NOT_ACTIVE_DATE / COUNTER_NOT_ASSIGNED_TO_EVENT_DAY / COUNTER_DISABLED, 401 COUNTER_INACTIVE / UNAUTHORIZED, 429 RATE_LIMITED. A NEW idempotency key is generated for every send.',
        pre: [setVar('idempotencyKey', "pm.variables.replaceIn('{{$guid}}')"), setVar('lastIdempotencyKey', "pm.collectionVariables.get('idempotencyKey')")],
        body: { orderId: '{{orderId}}', idempotencyKey: '{{idempotencyKey}}' },
        test: [json, "pm.test('no attendance status fields', () => pm.expect(JSON.stringify(body)).to.not.match(/PRESENT|ABSENT/));"] },
      { name: 'Retry last check-in (same idempotency key)', method: 'POST', path: 'api/v1/checkins', auth: 'counter', expect: [200],
        desc: 'Re-sends the previous request with the SAME key: returns the original entry (data.replayed = true) and creates nothing new.',
        body: { orderId: '{{orderId}}', idempotencyKey: '{{lastIdempotencyKey}}' },
        test: [json, "pm.test('replayed', () => pm.expect(body.data.replayed).to.eql(true));"] },
      { name: 'Check-in with invalid Order ID', method: 'POST', path: 'api/v1/checkins', auth: 'counter', expect: [404, 403],
        pre: [setVar('idempotencyKey', "pm.variables.replaceIn('{{$guid}}')")],
        body: { orderId: 'DOES-NOT-EXIST', idempotencyKey: '{{idempotencyKey}}' } },
      { name: 'Check-in history (this counter)', method: 'GET', path: 'api/v1/checkins/history', auth: 'counter',
        query: [['page', '1'], ['pageSize', '25'], ['eventDay', 'DAY_1', true], ['sortOrder', 'desc']] },
      { name: 'Counter logout', method: 'POST', path: 'api/v1/auth/counter/logout', auth: 'counter',
        desc: 'Revokes the current session, sets logout_at and live_status INACTIVE (if no other valid session).' },
    ]),

    folder('Admin / Counters', 'Counter CRUD, credentials, enable/disable and session control. Password hashes are never returned.', [
      { name: 'List counters', method: 'GET', path: 'api/v1/admin/counters', auth: 'admin',
        query: [['page', '1'], ['pageSize', '50'], ['q', '', true], ['isEnabled', 'true', true], ['liveStatus', 'ACTIVE', true], ['sortBy', 'counterId'], ['sortOrder', 'asc']],
        test: [json, "if (body.data.items.length) " + setVar('counterUuid', 'body.data.items[0].id'), "pm.test('summary present', () => pm.expect(body.data.summary).to.have.property('active'));"] },
      { name: 'Create counter', method: 'POST', path: 'api/v1/admin/counters', auth: 'admin', expect: [201, 409],
        body: { counterId: 'COUNTER_21', deviceId: 'DEVICE_21', loginId: 'COUNTER_LOGIN_21', password: 'Str0ng-Initial-Pass', assignedOperator: 'Operator 21', assignedEventDays: ['DAY_1', 'DAY_2'], isEnabled: true, allowMultipleSessions: false },
        test: [json, "if (body.data && body.data.id) " + setVar('counterUuid', 'body.data.id')] },
      { name: 'Get counter', method: 'GET', path: 'api/v1/admin/counters/{{counterUuid}}', auth: 'admin' },
      { name: 'Update counter', method: 'PUT', path: 'api/v1/admin/counters/{{counterUuid}}', auth: 'admin',
        body: { deviceId: 'DEVICE_21', assignedOperator: 'New Operator Name', assignedEventDays: ['DAY_1', 'DAY_2'], allowMultipleSessions: false } },
      { name: 'Disable counter (revokes sessions)', method: 'PATCH', path: 'api/v1/admin/counters/{{counterUuid}}/status', auth: 'admin', body: { isEnabled: false } },
      { name: 'Enable counter', method: 'PATCH', path: 'api/v1/admin/counters/{{counterUuid}}/status', auth: 'admin', body: { isEnabled: true } },
      { name: 'Reset password', method: 'POST', path: 'api/v1/admin/counters/{{counterUuid}}/reset-password', auth: 'admin', body: { password: 'N3w-Counter-Password' },
        desc: 'Sets the password provided by the administrator and revokes active sessions.' },
      { name: 'Counter activity (sessions, entries, attempts)', method: 'GET', path: 'api/v1/admin/counters/{{counterUuid}}/activity', auth: 'admin',
        query: [['type', 'all'], ['page', '1'], ['pageSize', '25']] },
    ]),

    folder('Admin / Attendees', 'Attendee management and the two-step Excel import.', [
      { name: 'List attendees (search + pagination)', method: 'GET', path: 'api/v1/admin/attendees', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25'], ['q', '', true], ['orderId', '', true], ['name', '', true], ['contactNo', '', true], ['registrationType', '', true], ['sortBy', 'createdAt'], ['sortOrder', 'desc']],
        test: [json, "if (body.data.items.length) " + setVar('attendeeId', 'body.data.items[0].id')] },
      { name: 'Create attendee', method: 'POST', path: 'api/v1/admin/attendees', auth: 'admin', expect: [201, 409],
        body: { orderId: 'KRATU-90001', name: 'Test Attendee', company: 'Example Co', contactNo: '0987654321', registrationType: 'VIP', email: 'test@example.com', mealPreference: 'VEG' },
        test: [json, "if (body.data && body.data.id) " + setVar('attendeeId', 'body.data.id')] },
      { name: 'Get attendee (details + entry stats)', method: 'GET', path: 'api/v1/admin/attendees/{{attendeeId}}', auth: 'admin' },
      { name: 'Update attendee', method: 'PUT', path: 'api/v1/admin/attendees/{{attendeeId}}', auth: 'admin', body: { company: 'Updated Co', contactNo: null } },
      { name: 'Attendee activity (entry history + rejected attempts)', method: 'GET', path: 'api/v1/admin/attendees/{{attendeeId}}/activity', auth: 'admin', query: [['page', '1'], ['pageSize', '25']] },
      { name: 'Delete attendee', method: 'DELETE', path: 'api/v1/admin/attendees/{{attendeeId}}', auth: 'admin', expect: [200, 409],
        desc: '409 ATTENDEE_HAS_HISTORY if the attendee has any entry or linked attempt (audit data is preserved).' },
      { name: 'Import: preview (upload .xlsx)', method: 'POST', path: 'api/v1/admin/attendees/import/preview', auth: 'admin', file: true,
        desc: 'Select an .xlsx in the "file" field. Columns: Order ID | Name | Company | Contact No. | Registration Type | Email Id | Meal Preference (Veg or Non-Veg; others ignored). Nothing is inserted.',
        test: [json, "if (body.data && body.data.importId) " + setVar('importId', 'body.data.importId')] },
      { name: 'Import: confirm', method: 'POST', path: 'api/v1/admin/attendees/import/confirm', auth: 'admin',
        body: { importId: '{{importId}}', confirm: true },
        desc: 'Idempotent: confirming the same importId again returns the stored result (alreadyConfirmed = true) without inserting anything.' },
    ]),

    folder('Reports', 'All values are computed from entries and check-in attempts. Add format=csv or format=xlsx to export.', [
      { name: 'Summary (dashboard)', method: 'GET', path: 'api/v1/reports/summary', auth: 'admin', query: [['eventDay', 'DAY_1', true]] },
      { name: 'Day 1 report', method: 'GET', path: 'api/v1/reports/day/DAY_1', auth: 'admin' },
      { name: 'Day 2 report', method: 'GET', path: 'api/v1/reports/day/DAY_2', auth: 'admin' },
      { name: 'Entries (filters)', method: 'GET', path: 'api/v1/reports/entries', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25'], ['eventDay', '', true], ['counterId', '', true], ['operator', '', true], ['orderId', '', true], ['from', '2026-11-20', true], ['to', '2026-11-21', true], ['sortBy', 'scannedAt'], ['sortOrder', 'desc'], ['format', 'json']] },
      { name: 'Entries export (CSV)', method: 'GET', path: 'api/v1/reports/entries', auth: 'admin', query: [['format', 'csv']] },
      { name: 'Entries export (Excel)', method: 'GET', path: 'api/v1/reports/entries', auth: 'admin', query: [['format', 'xlsx']] },
      { name: 'Attempts (accepted + rejected)', method: 'GET', path: 'api/v1/reports/attempts', auth: 'admin',
        query: [['page', '1'], ['pageSize', '25'], ['result', 'REJECTED', true], ['status', 'INVALID_CODE', true], ['eventDay', '', true], ['counterId', '', true], ['operator', '', true], ['orderId', '', true], ['from', '', true], ['to', '', true]] },
      { name: 'Mark attempt not permitted', method: 'PATCH', path: 'api/v1/reports/attempts/{{attemptId}}/status', auth: 'admin',
        body: { status: 'NOT_PERMITTED', rejectionReason: 'Manual review failed' } },
      { name: 'Restore attempt as accepted', method: 'PATCH', path: 'api/v1/reports/attempts/{{attemptId}}/status', auth: 'admin',
        body: { status: 'ACCEPTED' } },
      { name: 'Rejected attempts report', method: 'GET', path: 'api/v1/reports/attempts', auth: 'admin', query: [['result', 'REJECTED']] },
      { name: 'Attempts export (Excel)', method: 'GET', path: 'api/v1/reports/attempts', auth: 'admin', query: [['format', 'xlsx']] },
      { name: 'Consolidated per-attendee report', method: 'GET', path: 'api/v1/reports/consolidated', auth: 'admin', query: [['sortBy', 'orderId'], ['sortOrder', 'asc'], ['format', 'json']] },
      { name: 'Consolidated export (CSV)', method: 'GET', path: 'api/v1/reports/consolidated', auth: 'admin', query: [['format', 'csv']] },
      { name: 'Counter-wise report', method: 'GET', path: 'api/v1/reports/counters', auth: 'admin', query: [['eventDay', '', true], ['format', 'json']] },
      { name: 'Operator-wise report', method: 'GET', path: 'api/v1/reports/operators', auth: 'admin', query: [['eventDay', '', true], ['format', 'json']] },
      { name: 'Recent activity', method: 'GET', path: 'api/v1/reports/recent', auth: 'admin', query: [['limit', '25']] },
    ]),
  ],
};

const environment = {
  id: 'kratu-local', name: 'KRATU Local', _postman_variable_scope: 'environment',
  values: [
    { key: 'baseUrl', value: 'http://localhost:3000', type: 'default', enabled: true },
    { key: 'adminEmail', value: 'admin@kratu.test', type: 'default', enabled: true },
    { key: 'adminPassword', value: '', type: 'secret', enabled: true },
    { key: 'counterLoginId', value: 'COUNTER_LOGIN_01', type: 'default', enabled: true },
    { key: 'counterPassword', value: '', type: 'secret', enabled: true },
  ],
};

const dir = path.resolve(__dirname, '../postman');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'KRATU-Backend.postman_collection.json'), JSON.stringify(collection, null, 2) + '\n');
fs.writeFileSync(path.join(dir, 'KRATU-Local.postman_environment.json'), JSON.stringify(environment, null, 2) + '\n');
const count = collection.item.reduce((n, f) => n + f.item.length, 0);
console.log(`Wrote Postman collection (${collection.item.length} folders, ${count} requests) and environment to ${dir}`);
