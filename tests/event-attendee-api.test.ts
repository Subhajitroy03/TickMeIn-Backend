import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import {
  attendeeFieldDefinitions, attendeeImports, attendees, eventAuditLogs, eventOrderIds, importPreviews,
} from '../src/db/schema';
import {
  ADMIN, api, asAdmin, makeAttendee, makeXlsx, resetDb, seedEvent,
} from './helpers';
import { attendeeExportQuery, listFieldsQuery } from '../src/modules/attendees/attendee-config.schemas';
import { eventAttendeeListQuery } from '../src/modules/attendees/attendee.schemas';

const root = '/api/v1/admin/events';
let token: string;
let eventId: string;

const eventPath = (suffix = '') => `${root}/${eventId}${suffix ? `/${suffix}` : ''}`;
const fieldPath = () => eventPath('attendee-fields');
const attendeePath = () => eventPath('attendees');
const importPath = () => `${attendeePath()}/import`;
const createField = (body: Record<string, unknown>) => asAdmin(token).post(fieldPath()).send(body);
const generateIds = (count: number) => asAdmin(token).post(eventPath('order-ids/generate')).send({ count });

function eventUpload(file: Buffer, filename = 'attendees.xlsx') {
  const contentType = filename.endsWith('.csv') ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return api().post(`${importPath()}/preview`).set('Authorization', `Bearer ${token}`)
    .attach('file', file, { filename, contentType });
}

async function createViewOnlyAdmin() {
  const catalog = (await asAdmin(token).get('/api/v1/admin/permissions')).body.data;
  const viewId = catalog.find((permission: { section: string; action: string }) =>
    permission.section === 'attendees' && permission.action === 'view').id;
  const role = await asAdmin(token).post('/api/v1/admin/roles')
    .send({ name: 'Attendee reader', permissionIds: [viewId] });
  const user = await asAdmin(token).post('/api/v1/admin/users')
    .send({ email: 'attendee-reader@example.com', password: 'Reader#Pass123', roleId: role.body.data.id });
  const login = await api().post('/api/v1/auth/admin/login')
    .send({ email: 'attendee-reader@example.com', password: 'Reader#Pass123' });
  expect(role.status).toBe(201);
  expect(user.status).toBe(201);
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

beforeEach(async () => {
  await resetDb();
  eventId = (await seedEvent()).id;
  token = await api().post('/api/v1/auth/admin/login').send(ADMIN).then((response) => response.body.data.token);
});

describe('event attendee API authentication and event scoping', () => {
  it('requires an admin token and validates event IDs', async () => {
    expect((await api().get(eventPath('attendee-config'))).status).toBe(401);
    expect((await asAdmin(token).get(`${root}/not-a-uuid/attendee-config`)).status).toBe(422);
    expect((await asAdmin(token).get(`${root}/00000000-0000-4000-8000-000000000000/attendee-config`)).status).toBe(404);
  });

  it('does not expose attendees or fields across event boundaries', async () => {
    const secondEvent = await asAdmin(token).post('/api/v1/admin/events')
      .send({ eventName: 'Second Event', eventDate: '2027-01-02', timezone: 'UTC' });
    const otherEventId = secondEvent.body.data.id as string;
    const firstEventField = await createField({ fieldKey: 'ticket_type', fieldName: 'Ticket type', dataType: 'STRING' });
    const sameKeyInOtherEvent = await asAdmin(token).post(`${root}/${otherEventId}/attendee-fields`)
      .send({ fieldKey: 'ticket_type', fieldName: 'Ticket type', dataType: 'STRING' });
    const attendee = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'EVENT-SCOPED-1', name: 'First Event Person', customValues: { ticket_type: 'VIP' } });

    expect(sameKeyInOtherEvent.status).toBe(201);
    const otherFields = (await asAdmin(token).get(`${root}/${otherEventId}/attendee-fields`)).body.data as Array<{ id: string; eventId: string }>;
    expect(otherFields).toHaveLength(1);
    expect(otherFields[0].eventId).toBe(otherEventId);
    expect(otherFields[0].id).not.toBe(firstEventField.body.data.id);
    expect((await asAdmin(token).get(`${root}/${otherEventId}/attendees`)).body.data.pagination.total).toBe(0);
    expect((await asAdmin(token).get(`${root}/${otherEventId}/attendees/${attendee.body.data.id}`)).status).toBe(404);
  });

  it('limits non-owner users to their granted attendee permissions', async () => {
    const readerToken = await createViewOnlyAdmin();
    const archived = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'VIEW-ARCHIVED', name: 'Archived attendee' });
    await asAdmin(token).delete(`${attendeePath()}/${archived.body.data.id}`);
    expect((await asAdmin(readerToken).get(eventPath('attendee-config'))).status).toBe(200);
    expect((await asAdmin(readerToken).get(fieldPath())).status).toBe(200);
    expect((await asAdmin(readerToken).get(eventPath('audit'))).status).toBe(200);
    const archivedList = await asAdmin(readerToken).get(`${attendeePath()}?includeArchived=true&orderId=VIEW-ARCHIVED`);
    expect(archivedList.body.data.items).toMatchObject([
      { id: archived.body.data.id, archivedAt: expect.any(String) },
    ]);
    expect((await asAdmin(readerToken).post(`${attendeePath()}/${archived.body.data.id}/restore`)).status).toBe(403);
    expect((await asAdmin(readerToken).put(eventPath('attendee-config'))
      .send({ codeFormat: 'QR' })).status).toBe(403);
    expect((await asAdmin(readerToken).post(fieldPath())
      .send({ fieldKey: 'x', fieldName: 'X', dataType: 'STRING' })).status).toBe(403);
    expect((await asAdmin(readerToken).post(eventPath('order-ids/generate')).send({ count: 1 })).status).toBe(403);
    expect((await asAdmin(readerToken).post(attendeePath())
      .send({ orderId: 'NO-CREATE', name: 'No permission' })).status).toBe(403);
    expect((await asAdmin(readerToken).post(`${importPath()}/preview`)).status).toBe(403);
    expect((await asAdmin(readerToken).get(`${attendeePath()}/export`)).status).toBe(403);
  });

  it('does not treat attendees:update as permission to restore an attendee', async () => {
    const catalog = (await asAdmin(token).get('/api/v1/admin/permissions')).body.data;
    const updateId = catalog.find((permission: { section: string; action: string }) =>
      permission.section === 'attendees' && permission.action === 'update').id;
    const role = await asAdmin(token).post('/api/v1/admin/roles')
      .send({ name: 'Attendee updater only', permissionIds: [updateId] });
    await asAdmin(token).post('/api/v1/admin/users')
      .send({ email: 'attendee-updater@example.com', password: 'Updater#Pass123', roleId: role.body.data.id });
    const login = await api().post('/api/v1/auth/admin/login')
      .send({ email: 'attendee-updater@example.com', password: 'Updater#Pass123' });
    const attendee = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'RESTORE-PERMISSION', name: 'Permission check' });
    await asAdmin(token).delete(`${attendeePath()}/${attendee.body.data.id}`);
    expect((await asAdmin(login.body.data.token).post(`${attendeePath()}/${attendee.body.data.id}/restore`)).status)
      .toBe(403);
  });
});

describe('attendee configuration and field definitions', () => {
  it('accepts archive query flags as strings or pre-coerced booleans', () => {
    expect(listFieldsQuery.parse({ includeArchived: 'true' }).includeArchived).toBe(true);
    expect(listFieldsQuery.parse({ includeArchived: true }).includeArchived).toBe(true);
    expect(eventAttendeeListQuery.parse({ includeArchived: 'false' }).includeArchived).toBe(false);
    expect(eventAttendeeListQuery.parse({ includeArchived: false }).includeArchived).toBe(false);
    expect(attendeeExportQuery.parse({
      includeArchivedAttendees: true,
      includeArchivedFields: 'false',
    })).toEqual({ includeArchivedAttendees: true, includeArchivedFields: false });
    expect(attendeeExportQuery.parse({})).toEqual({
      includeArchivedAttendees: false,
      includeArchivedFields: false,
    });
  });

  it('returns defaults and increments schema version only for schema-affecting settings', async () => {
    const initial = (await asAdmin(token).get(eventPath('attendee-config'))).body.data;
    expect(initial.attendeeSchemaVersion).toBe(1);
    expect(initial.codeFormat).toBe('BARCODE');

    const generator = {
      preset: 'custom', method: 'random', length: 10, uppercase: true, lowercase: true,
      numbers: true, specialCharacters: false, specialCharacterSet: '-_', prefix: 'EV', separator: '-',
    };
    const unrelated = await asAdmin(token).put(eventPath('attendee-config'))
      .send({ orderIdConfig: generator, codeFormat: 'QR' });
    expect(unrelated.status).toBe(200);
    expect(unrelated.body.data.attendeeSchemaVersion).toBe(1);

    const aliasUpdate = await asAdmin(token).put(eventPath('attendee-config'))
      .send({ orderIdExcelAliases: ['Order ID', 'Registration Code'] });
    expect(aliasUpdate.body.data.attendeeSchemaVersion).toBe(2);
    const noOp = await asAdmin(token).put(eventPath('attendee-config'))
      .send({ orderIdExcelAliases: ['Order ID', 'Registration Code'] });
    expect(noOp.body.data.attendeeSchemaVersion).toBe(2);

    const nameUpdate = await asAdmin(token).put(eventPath('attendee-config'))
      .send({ nameExcelAliases: ['Name', 'Participant'] });
    expect(nameUpdate.body.data.attendeeSchemaVersion).toBe(3);
  });

  it('rejects invalid ID configuration, unsupported code formats, and empty updates', async () => {
    const baseConfig = {
      preset: 'custom', method: 'random', length: 8, uppercase: false, lowercase: false,
      numbers: false, specialCharacters: false, specialCharacterSet: '-_', prefix: '', separator: '',
    };
    expect((await asAdmin(token).put(eventPath('attendee-config'))
      .send({ orderIdConfig: baseConfig })).status).toBe(422);
    expect((await asAdmin(token).put(eventPath('attendee-config'))
      .send({ orderIdConfig: { ...baseConfig, numbers: true, specialCharacters: true, specialCharacterSet: '!?@' } })).status).toBe(422);
    expect((await asAdmin(token).put(eventPath('attendee-config'))
      .send({ codeFormat: 'QR_CODE' })).status).toBe(422);
    expect((await asAdmin(token).put(eventPath('attendee-config')).send({})).status).toBe(422);
  });

  it('validates field keys, types, defaults, and select options', async () => {
    expect((await createField({ fieldKey: 'Bad-Key', fieldName: 'Bad', dataType: 'STRING' })).status).toBe(422);
    expect((await createField({ fieldKey: 'meal', fieldName: 'Meal', dataType: 'SELECT' })).status).toBe(422);
    expect((await createField({
      fieldKey: 'meal', fieldName: 'Meal', dataType: 'SELECT', options: ['VEG', 'VEG'],
    })).status).toBe(422);
    expect((await createField({
      fieldKey: 'quantity', fieldName: 'Quantity', dataType: 'NUMBER', defaultValue: 'many',
    })).status).toBe(422);

    const created = await createField({
      fieldKey: 'meal', fieldName: 'Meal', dataType: 'SELECT', options: ['VEG', 'NON_VEG'],
      defaultValue: 'VEG', isRequired: true, excelAliases: ['Food choice'],
    });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ fieldKey: 'meal', defaultValue: 'VEG', isRequired: true });
    expect((await createField({ fieldKey: 'meal', fieldName: 'Duplicate', dataType: 'STRING' })).body.error.code)
      .toBe('DUPLICATE_FIELD_KEY');
    expect((await asAdmin(token).patch(`${fieldPath()}/${created.body.data.id}`)
      .send({ fieldKey: 'renamed' })).status).toBe(422);
  });

  it('orders and archives fields, preserves their values, and prevents key reuse', async () => {
    const first = await createField({ fieldKey: 'company', fieldName: 'Company', dataType: 'STRING' });
    const second = await createField({ fieldKey: 'seat', fieldName: 'Seat', dataType: 'STRING' });
    const versionBeforeOrder = (await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion;
    const reordered = await asAdmin(token).put(`${fieldPath()}/order`)
      .send({ fieldKeys: ['seat', 'company'] });
    expect(reordered.status).toBe(200);
    expect(reordered.body.data.map((field: { fieldKey: string }) => field.fieldKey)).toEqual(['seat', 'company']);
    expect((await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion)
      .toBe(versionBeforeOrder + 1);
    expect((await asAdmin(token).put(`${fieldPath()}/order`)
      .send({ fieldKeys: ['seat', 'company'] })).status).toBe(200);
    expect((await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion)
      .toBe(versionBeforeOrder + 1);
    expect((await asAdmin(token).put(`${fieldPath()}/order`).send({ fieldKeys: ['seat'] })).status).toBe(422);

    const attendee = await asAdmin(token).post(attendeePath()).send({
      orderId: 'ARCHIVE-FIELD-1', name: 'Field Holder', customValues: { seat: 'A-1', company: 'Keep Co' },
    });
    const archived = await asAdmin(token).post(`${fieldPath()}/${second.body.data.id}/archive`);
    expect(archived.body.data.isActive).toBe(false);
    const versionAfterArchive = (await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion;
    expect(versionAfterArchive).toBe(versionBeforeOrder + 2);
    expect((await asAdmin(token).get(fieldPath())).body.data.map((field: { fieldKey: string }) => field.fieldKey))
      .not.toContain('seat');
    expect((await asAdmin(token).get(`${fieldPath()}?includeArchived=true`)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ fieldKey: 'seat', isActive: false })]));
    expect((await asAdmin(token).post(attendeePath()).send({
      orderId: 'ARCHIVE-FIELD-2', name: 'Invalid Archived Value', customValues: { seat: 'B-1' },
    })).body.error.code).toBe('INVALID_ATTENDEE_FIELDS');
    const [stored] = await db.select().from(attendees).where(eq(attendees.id, attendee.body.data.id));
    expect(stored.customValues.seat).toBe('A-1');
    expect((await createField({ fieldKey: 'seat', fieldName: 'New Seat', dataType: 'STRING' })).body.error.code)
      .toBe('DUPLICATE_FIELD_KEY');
    expect(first.body.data.fieldKey).toBe('company');
  });

  it('versions field validation and mapping changes, but not unrelated or no-op changes', async () => {
    const initial = (await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion;
    const field = await createField({ fieldKey: 'registration_type', fieldName: 'Registration type', dataType: 'STRING' });
    const createdVersion = (await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion;
    expect(createdVersion).toBe(initial + 1);

    const mapped = await asAdmin(token).patch(`${fieldPath()}/${field.body.data.id}`)
      .send({ excelAliases: ['Pass type'], isRequired: true });
    expect(mapped.status).toBe(200);
    const changedVersion = (await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion;
    expect(changedVersion).toBe(createdVersion + 1);
    await asAdmin(token).patch(`${fieldPath()}/${field.body.data.id}`)
      .send({ excelAliases: ['Pass type'], isRequired: true });
    expect((await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion).toBe(changedVersion);

    await asAdmin(token).put(eventPath('attendee-config')).send({ codeFormat: 'QR' });
    expect((await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion).toBe(changedVersion);
    await asAdmin(token).post(attendeePath()).send({
      orderId: 'FIELD-TYPE-CHANGE', name: 'Existing value', customValues: { registration_type: 'VIP' },
    });
    const incompatible = await asAdmin(token).patch(`${fieldPath()}/${field.body.data.id}`)
      .send({ dataType: 'NUMBER' });
    expect(incompatible.status).toBe(409);
    expect(incompatible.body.error.code).toBe('FIELD_CHANGE_INCOMPATIBLE');
  });

  it.each([
    ['STRING', 'ok', 123],
    ['NUMBER', 1.5, '1.5'],
    ['EMAIL', 'person@example.com', 'not-an-email'],
    ['DATE', '2000-02-29', '2001-02-29'],
    ['BOOLEAN', false, 'false'],
    ['SELECT', 'A', 'C'],
    ['MULTI_SELECT', ['A'], ['C']],
  ] as const)('validates %s attendee values', async (dataType, validValue, invalidValue) => {
    const options = dataType === 'SELECT' || dataType === 'MULTI_SELECT' ? ['A', 'B'] : undefined;
    const field = await createField({
      fieldKey: 'typed_value', fieldName: 'Typed value', dataType,
      ...(options ? { options } : {}),
    });
    expect(field.status).toBe(201);
    const invalid = await asAdmin(token).post(attendeePath()).send({
      orderId: 'BAD-TYPE-1', name: 'Invalid typed value', customValues: { typed_value: invalidValue },
    });
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.code).toBe('INVALID_ATTENDEE_FIELDS');
    const valid = await asAdmin(token).post(attendeePath()).send({
      orderId: 'GOOD-TYPE-1', name: 'Valid typed value', customValues: { typed_value: validValue },
    });
    expect(valid.status).toBe(201);
  });
});

describe('Order ID generation and attendee CRUD', () => {
  it('generates and assigns an Order ID when attendee creation omits it', async () => {
    const config = {
      preset: 'custom', method: 'sequential', length: 6, uppercase: false, lowercase: false,
      numbers: true, specialCharacters: false, specialCharacterSet: '-_', prefix: 'T', separator: '-',
    };
    await asAdmin(token).put(eventPath('attendee-config')).send({ orderIdConfig: config });

    const created = await asAdmin(token).post(attendeePath()).send({ name: 'Generated ID attendee' });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ orderId: 'T-0001', name: 'Generated ID attendee' });
    expect(created.body.data.scanId).toMatch(/^[A-HJ-NP-Z2-9]{10}$/);
    const [registryEntry] = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'T-0001')));
    expect(registryEntry.state).toBe('ASSIGNED');
  });

  it('generates persistent sequential reservations and claims them transactionally', async () => {
    const config = {
      preset: 'custom', method: 'sequential', length: 6, uppercase: false, lowercase: false,
      numbers: true, specialCharacters: false, specialCharacterSet: '-_', prefix: 'T', separator: '-',
    };
    expect((await asAdmin(token).put(eventPath('attendee-config')).send({ orderIdConfig: config })).status).toBe(200);
    const generated = await generateIds(3);
    expect(generated.status).toBe(201);
    expect(generated.body.data.orderIds).toEqual(['T-0001', 'T-0002', 'T-0003']);
    expect(generated.body.data.state).toBe('RESERVED');

    const [reserved] = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'T-0001')));
    expect(reserved.state).toBe('RESERVED');

    const created = await asAdmin(token).post(attendeePath()).send({
      orderId: 'T-0001', name: 'Reserved ID Owner',
    });
    expect(created.status).toBe(201);
    const [claimed] = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'T-0001')));
    expect(claimed.state).toBe('ASSIGNED');
    const changedOrderId = await asAdmin(token).put(`${attendeePath()}/${created.body.data.id}`)
      .send({ orderId: 'T-0003' });
    expect(changedOrderId.status).toBe(200);
    const [previousId] = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'T-0001')));
    const [newId] = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'T-0003')));
    expect(previousId.state).toBe('ASSIGNED');
    expect(newId.state).toBe('ASSIGNED');
    expect((await asAdmin(token).post(attendeePath()).send({ orderId: 'T-0001', name: 'Duplicate' })).body.error.code)
      .toBe('DUPLICATE_ORDER_ID');

    const voided = await asAdmin(token).post(`${eventPath('order-ids')}/T-0002/void`);
    expect(voided.body.data.state).toBe('VOID');
    expect((await asAdmin(token).post(attendeePath()).send({ orderId: 'T-0002', name: 'Voided' })).body.error.code)
      .toBe('VOID_ORDER_ID');
    expect((await asAdmin(token).post(`${eventPath('order-ids')}/T-0001/void`)).body.error.code)
      .toBe('ORDER_ID_NOT_RESERVED');
    expect((await generateIds(501)).status).toBe(422);
  });

  it('generates unique random IDs and serializes concurrent claims', async () => {
    const [firstBatch, secondBatch] = await Promise.all([generateIds(10), generateIds(10)]);
    expect(firstBatch.status).toBe(201);
    expect(secondBatch.status).toBe(201);
    const ids = [...firstBatch.body.data.orderIds, ...secondBatch.body.data.orderIds] as string[];
    expect(new Set(ids).size).toBe(20);
    expect(ids.every((id) => /^[A-HJ-NP-Z2-9]{8}$/.test(id))).toBe(true);

    const claims = await Promise.all([
      asAdmin(token).post(attendeePath()).send({ orderId: 'RACE-CLAIM', name: 'Claim A' }),
      asAdmin(token).post(attendeePath()).send({ orderId: 'RACE-CLAIM', name: 'Claim B' }),
    ]);
    expect(claims.map((response) => response.status).sort()).toEqual([201, 409]);
    const rows = await db.select().from(attendees)
      .where(and(eq(attendees.eventId, eventId), eq(attendees.orderId, 'RACE-CLAIM')));
    expect(rows).toHaveLength(1);
  });

  it('rejects insufficient random formats and rolls back an exhausted sequential batch', async () => {
    const randomConfig = {
      preset: 'custom', method: 'random', length: 1, uppercase: false, lowercase: false,
      numbers: true, specialCharacters: false, specialCharacterSet: '-_', prefix: '', separator: '',
    };
    expect((await asAdmin(token).put(eventPath('attendee-config')).send({ orderIdConfig: randomConfig })).status)
      .toBe(200);
    const tooSmall = await generateIds(1);
    expect(tooSmall.status).toBe(409);
    expect(tooSmall.body.error.code).toBe('ORDER_ID_SPACE_TOO_SMALL');

    const sequentialConfig = { ...randomConfig, method: 'sequential' };
    await asAdmin(token).put(eventPath('attendee-config')).send({ orderIdConfig: sequentialConfig });
    expect((await generateIds(9)).body.data.orderIds).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9']);
    const exhausted = await generateIds(1);
    expect(exhausted.status).toBe(409);
    expect(exhausted.body.error.code).toBe('ORDER_ID_SPACE_EXHAUSTED');
    const registry = await db.select().from(eventOrderIds).where(eq(eventOrderIds.eventId, eventId));
    expect(registry).toHaveLength(9);
  });

  it('allows the same Order ID in different events but scopes duplicates within one event', async () => {
    const secondEvent = await asAdmin(token).post('/api/v1/admin/events')
      .send({ eventName: 'Another Event', eventDate: '2027-01-03', timezone: 'UTC' });
    const first = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'SHARED-ID', name: 'First Event' });
    const second = await asAdmin(token).post(`${root}/${secondEvent.body.data.id}/attendees`)
      .send({ orderId: 'SHARED-ID', name: 'Second Event' });
    const duplicate = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'SHARED-ID', name: 'Duplicate First Event' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(duplicate.status).toBe(409);
  });

  it('does not consume an Order ID when dynamic field validation fails', async () => {
    await createField({ fieldKey: 'required_text', fieldName: 'Required text', dataType: 'STRING', isRequired: true });
    const invalid = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'RETRY-AFTER-FAILURE', name: 'Invalid', customValues: {} });
    expect(invalid.status).toBe(422);
    const registry = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'RETRY-AFTER-FAILURE')));
    expect(registry).toHaveLength(0);
    const valid = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'RETRY-AFTER-FAILURE', name: 'Valid', customValues: { required_text: 'ok' } });
    expect(valid.status).toBe(201);
  });

  it('rolls back a replacement Order ID claim when an attendee update fails validation', async () => {
    await createField({ fieldKey: 'required_text', fieldName: 'Required text', dataType: 'STRING', isRequired: true });
    const created = await asAdmin(token).post(attendeePath()).send({
      orderId: 'KEEP-ASSIGNED', name: 'Existing attendee', customValues: { required_text: 'ok' },
    });
    const failed = await asAdmin(token).put(`${attendeePath()}/${created.body.data.id}`).send({
      orderId: 'ROLLBACK-CLAIM', customValues: { required_text: null },
    });
    expect(failed.status).toBe(422);
    const [oldId] = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'KEEP-ASSIGNED')));
    const newId = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, 'ROLLBACK-CLAIM')));
    expect(oldId.state).toBe('ASSIGNED');
    expect(newId).toHaveLength(0);
    expect((await asAdmin(token).get(`${attendeePath()}/${created.body.data.id}`)).body.data.orderId)
      .toBe('KEEP-ASSIGNED');
  });

  it('supports attendee filtering, pagination, partial updates, and event-scoped detail/activity', async () => {
    await createField({ fieldKey: 'badge', fieldName: 'Badge', dataType: 'STRING' });
    await createField({ fieldKey: 'note', fieldName: 'Note', dataType: 'STRING' });
    const first = await asAdmin(token).post(attendeePath()).send({
      orderId: 'SEARCH-001', name: 'Ava Example', customValues: { badge: 'GOLD', note: 'keep me' },
    });
    await asAdmin(token).post(attendeePath()).send({ orderId: 'SEARCH-002', name: 'Ben Example' });
    const list = await asAdmin(token).get(`${attendeePath()}?name=example&page=1&pageSize=1`);
    expect(list.body.data.items).toHaveLength(1);
    expect(list.body.data.pagination).toMatchObject({ total: 2, totalPages: 2 });
    expect((await asAdmin(token).get(`${attendeePath()}?orderId=SEARCH-002`)).body.data.pagination.total).toBe(1);
    expect((await asAdmin(token).get(`${attendeePath()}?pageSize=101`)).status).toBe(422);

    const updated = await asAdmin(token).put(`${attendeePath()}/${first.body.data.id}`)
      .send({ name: 'Ava Updated', customValues: { badge: 'SILVER' } });
    expect(updated.body.data).toMatchObject({
      name: 'Ava Updated', customValues: { badge: 'SILVER', note: 'keep me' }, orderId: 'SEARCH-001',
    });
    const detail = await asAdmin(token).get(`${attendeePath()}/${first.body.data.id}`);
    expect(detail.body.data.entryStats.totalEntries).toBe(0);
    const activity = await asAdmin(token).get(`${attendeePath()}/${first.body.data.id}/activity`);
    expect(activity.body.data.entries.pagination.total).toBe(0);
  });

  it('filters and sorts only by active configured fields with type-checked values', async () => {
    await createField({ fieldKey: 'age', fieldName: 'Age', dataType: 'NUMBER' });
    await createField({ fieldKey: 'meal', fieldName: 'Meal', dataType: 'SELECT', options: ['VEG', 'NON_VEG'] });
    for (const attendee of [
      { orderId: 'DYNAMIC-09', name: 'Ava Example', customValues: { age: 9, meal: 'VEG' } },
      { orderId: 'DYNAMIC-21', name: 'Ben Example', customValues: { age: 21, meal: 'VEG' } },
      { orderId: 'DYNAMIC-30', name: 'Cleo Other', customValues: { age: 30, meal: 'NON_VEG' } },
    ]) await asAdmin(token).post(attendeePath()).send(attendee);

    const filters = encodeURIComponent(JSON.stringify({ age: 21, meal: 'VEG' }));
    const filtered = await asAdmin(token).get(`${attendeePath()}?name=example&fieldFilters=${filters}&sortField=age&sortOrder=desc`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.items.map((item: { orderId: string }) => item.orderId)).toEqual(['DYNAMIC-21']);
    const sorted = await asAdmin(token).get(`${attendeePath()}?sortField=age&sortOrder=desc`);
    expect(sorted.body.data.items.map((item: { orderId: string }) => item.orderId))
      .toEqual(['DYNAMIC-30', 'DYNAMIC-21', 'DYNAMIC-09']);
  });

  it('rejects malformed, unknown, archived, conflicting, or incorrectly typed dynamic queries safely', async () => {
    await createField({ fieldKey: 'score', fieldName: 'Score', dataType: 'NUMBER' });
    await createField({ fieldKey: 'comment', fieldName: 'Comment', dataType: 'STRING' });
    const malformed = await asAdmin(token).get(`${attendeePath()}?fieldFilters=%7Bbad`);
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.code).toBe('INVALID_ATTENDEE_FILTERS');

    const unknown = await asAdmin(token).get(`${attendeePath()}?fieldFilters=${encodeURIComponent('{"missing":"value"}')}`);
    expect(unknown.body.error.code).toBe('UNKNOWN_ATTENDEE_FIELD');
    const wrongType = await asAdmin(token).get(`${attendeePath()}?fieldFilters=${encodeURIComponent('{"score":"high"}')}`);
    expect(wrongType.body.error.code).toBe('INVALID_ATTENDEE_FILTER_VALUE');
    expect((await asAdmin(token).get(`${attendeePath()}?sortBy=name&sortField=score`)).status).toBe(422);

    const archived = await createField({ fieldKey: 'old_field', fieldName: 'Old field', dataType: 'STRING' });
    await asAdmin(token).post(`${fieldPath()}/${archived.body.data.id}/archive`);
    const archivedFilter = await asAdmin(token).get(`${attendeePath()}?fieldFilters=${encodeURIComponent('{"old_field":"x"}')}`);
    expect(archivedFilter.body.error.code).toBe('UNKNOWN_ATTENDEE_FIELD');
    const injection = await asAdmin(token).get(`${attendeePath()}?fieldFilters=${encodeURIComponent(JSON.stringify({
      comment: "' OR 1=1; DROP TABLE attendees;--",
    }))}`);
    expect(injection.status).toBe(200);
    expect(injection.body.data.pagination.total).toBe(0);
    expect((await asAdmin(token).get(attendeePath())).status).toBe(200);
  });

  it('rejects missing required fields, unknown fields, invalid attendee updates, and duplicate IDs', async () => {
    await createField({ fieldKey: 'required_email', fieldName: 'Email', dataType: 'EMAIL', isRequired: true });
    expect((await asAdmin(token).post(attendeePath()).send({ orderId: 'NO-NAME' })).status).toBe(422);
    expect((await asAdmin(token).post(attendeePath()).send({
      orderId: 'UNKNOWN-FIELD', name: 'Unknown', customValues: { not_configured: 'x' },
    })).body.error.code).toBe('INVALID_ATTENDEE_FIELDS');
    const created = await asAdmin(token).post(attendeePath()).send({
      orderId: 'EDIT-ME', name: 'Edit me', customValues: { required_email: 'person@example.com' },
    });
    const invalidUpdate = await asAdmin(token).put(`${attendeePath()}/${created.body.data.id}`)
      .send({ customValues: { required_email: 'invalid' } });
    expect(invalidUpdate.status).toBe(422);
    expect((await asAdmin(token).put(`${attendeePath()}/${created.body.data.id}`).send({})).status).toBe(422);
    expect((await asAdmin(token).put(`${attendeePath()}/00000000-0000-4000-8000-000000000000`)
      .send({ name: 'Missing' })).status).toBe(404);
  });
});

describe('event attendee import preview and confirmation', () => {
  it('imports CSV attendees without an Order ID column and returns assigned IDs', async () => {
    const config = {
      preset: 'custom', method: 'sequential', length: 8, uppercase: false, lowercase: false,
      numbers: true, specialCharacters: false, specialCharacterSet: '-_', prefix: 'CSV', separator: '-',
    };
    await asAdmin(token).put(eventPath('attendee-config')).send({ orderIdConfig: config });
    const preview = await eventUpload(Buffer.from('Name,Company\nFirst Person,Acme\nSecond Person,Beta\n', 'utf8'), 'attendees.csv');
    expect(preview.status).toBe(200);
    expect(preview.body.data.proposedMapping).not.toHaveProperty('order_id');
    expect(preview.body.data.validRows[0]).toMatchObject({ orderId: null, name: 'First Person' });

    const confirmed = await asAdmin(token).post(`${importPath()}/confirm`)
      .send({ importId: preview.body.data.importId, confirm: true });
    expect(confirmed.body.data).toMatchObject({
      imported: 2,
      importedRows: [
        { rowNumber: 2, name: 'First Person', orderId: 'CSV-0001' },
        { rowNumber: 3, name: 'Second Person', orderId: 'CSV-0002' },
      ],
    });
    expect((await db.select().from(attendees).where(eq(attendees.eventId, eventId)))
      .map((attendee) => attendee.orderId)).toEqual(['CSV-0001', 'CSV-0002']);
  });

  it('maps aliases, parses dynamic values, confirms once, and records import history', async () => {
    await createField({
      fieldKey: 'age', fieldName: 'Age', dataType: 'NUMBER', isRequired: true, excelAliases: ['Years old'],
    });
    const preview = await eventUpload(await makeXlsx([
      ['Registration ID', 'Name of the Applicant', 'Years old'],
      ['IMPORT-1', 'Riley Example', '28'],
    ]));
    expect(preview.status).toBe(200);
    expect(preview.body.data.proposedMapping).toMatchObject({
      order_id: 'Registration ID', name: 'Name of the Applicant', age: 'Years old',
    });
    expect(preview.body.data.validRows[0].customValues.age).toBe(28);
    const importId = preview.body.data.importId;
    const confirmUrl = `${importPath()}/confirm`;
    const otherEvent = await asAdmin(token).post('/api/v1/admin/events')
      .send({ eventName: 'Import Isolation', eventDate: '2027-01-04', timezone: 'UTC' });
    const crossEventConfirm = await asAdmin(token).post(`${root}/${otherEvent.body.data.id}/attendees/import/confirm`)
      .send({ importId, confirm: true });
    expect(crossEventConfirm.status).toBe(404);
    const confirmed = await asAdmin(token).post(confirmUrl).send({ importId, confirm: true });
    expect(confirmed.body.data).toMatchObject({ imported: 1, failed: 0, skipped: 0, alreadyConfirmed: false });
    expect((await asAdmin(token).post(confirmUrl).send({ importId, confirm: true })).body.data.alreadyConfirmed).toBe(true);

    const [stored] = await db.select().from(attendees)
      .where(and(eq(attendees.eventId, eventId), eq(attendees.orderId, 'IMPORT-1')));
    expect(stored.customValues.age).toBe(28);
    expect((await asAdmin(token).get(`${importPath()}/history`)).body.data)
      .toEqual(expect.arrayContaining([expect.objectContaining({ importedRows: 1, status: 'CONFIRMED' })]));
  });

  it('supports explicit mapping, UTF-8 CSV, and recognized first/last name columns', async () => {
    await createField({ fieldKey: 'meal', fieldName: 'Meal', dataType: 'STRING' });
    const mapped = await eventUpload(
      await makeXlsx([['Code', 'Applicant', 'Food'], ['MAP-1', 'Morgan', 'VEG']]),
    ).field('mapping', JSON.stringify({ order_id: 'Code', name: 'Applicant', meal: 'Food' }));
    expect(mapped.status).toBe(200);
    expect(mapped.body.data.validRows[0]).toMatchObject({ orderId: 'MAP-1', customValues: { meal: 'VEG' } });

    const csv = await eventUpload(Buffer.from('Order ID,First Name,Last Name\nCSV-1,Taylor,Lee\n', 'utf8'), 'attendees.csv');
    expect(csv.status).toBe(200);
    expect(csv.body.data.validRows[0]).toMatchObject({ orderId: 'CSV-1', name: 'Taylor Lee' });
  });

  it('excludes archived fields from default import mappings while retaining their stored values', async () => {
    const field = await createField({
      fieldKey: 'legacy_note', fieldName: 'Legacy note', dataType: 'STRING', excelAliases: ['Notes'],
    });
    const attendee = await asAdmin(token).post(attendeePath()).send({
      orderId: 'PRESERVE-1', name: 'Archived field value', customValues: { legacy_note: 'preserve' },
    });
    await asAdmin(token).post(`${fieldPath()}/${field.body.data.id}/archive`);

    const preview = await eventUpload(await makeXlsx([
      ['Order ID', 'Name', 'Notes'], ['PRESERVE-2', 'New row', 'not mapped'],
    ]));
    expect(preview.body.data.proposedMapping).not.toHaveProperty('legacy_note');
    expect(preview.body.data.unmappedColumns).toContain('Notes');
    const [stored] = await db.select().from(attendees)
      .where(eq(attendees.id, attendee.body.data.id));
    expect(stored.customValues.legacy_note).toBe('preserve');
  });

  it('reports missing, ambiguous, unknown, and invalid mappings or row values', async () => {
    const missing = await eventUpload(await makeXlsx([['Notes only'], ['Only a note']]));
    expect(missing.status).toBe(422);
    expect(missing.body.error.code).toBe('MISSING_COLUMNS');

    await createField({ fieldKey: 'first_choice', fieldName: 'First choice', dataType: 'STRING', excelAliases: ['Choice'] });
    await createField({ fieldKey: 'second_choice', fieldName: 'Second choice', dataType: 'STRING', excelAliases: ['Choice'] });
    const ambiguous = await eventUpload(await makeXlsx([
      ['Order ID', 'Name', 'Choice'], ['AMB-1', 'Ambiguous', 'x'],
    ]));
    expect(ambiguous.status).toBe(422);
    expect(ambiguous.body.error.code).toBe('AMBIGUOUS_COLUMN_MAPPING');

    const unknownMapping = await eventUpload(await makeXlsx([
      ['Order ID', 'Name'], ['MAP-UNKNOWN', 'Unknown'],
    ])).field('mapping', JSON.stringify({ missing_field: 'Name' }));
    expect(unknownMapping.status).toBe(422);
    expect(unknownMapping.body.error.code).toBe('INVALID_COLUMN_MAPPING');

  });

  it('marks invalid dynamic values as row errors without importing them', async () => {
    await createField({ fieldKey: 'age', fieldName: 'Age', dataType: 'NUMBER', isRequired: true });
    const preview = await eventUpload(await makeXlsx([
      ['Order ID', 'Name', 'Age'], ['BAD-ROW', 'Bad row', 'not a number'],
    ]));
    expect(preview.status).toBe(200);
    expect(preview.body.data).toMatchObject({ invalidCount: 1, validCount: 0 });
    expect(preview.body.data.invalidRows[0].errors).toContain('Age has an invalid number value');
  });

  it('skips duplicates, assigned/void IDs, and late claim races while allowing reserved IDs', async () => {
    await makeAttendee('ALREADY-ASSIGNED', { eventId });
    const reservedId = (await generateIds(1)).body.data.orderIds[0] as string;
    const voidId = (await generateIds(1)).body.data.orderIds[0] as string;
    await asAdmin(token).post(`${eventPath('order-ids')}/${encodeURIComponent(voidId)}/void`);

    const preview = await eventUpload(await makeXlsx([
      ['Order ID', 'Name'],
      ['DUP-IN-FILE', 'One'],
      ['DUP-IN-FILE', 'Two'],
      ['ALREADY-ASSIGNED', 'Existing'],
      [voidId, 'Voided'],
      [reservedId, 'Reserved'],
      ['LATE-CLAIM', 'Race'],
    ]));
    expect(preview.body.data.invalidRows).toHaveLength(2);
    expect(preview.body.data.existingCount).toBe(2);
    await asAdmin(token).post(attendeePath()).send({ orderId: 'LATE-CLAIM', name: 'Created after preview' });
    const confirmed = await asAdmin(token).post(`${importPath()}/confirm`)
      .send({ importId: preview.body.data.importId, confirm: true });
    expect(confirmed.body.data).toMatchObject({ imported: 1, skipped: 3, failed: 2 });
    const [claimedReservation] = await db.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, reservedId)));
    expect(claimedReservation.state).toBe('ASSIGNED');
  });

  it('rejects stale/expired previews, missing files, bad files, and invalid confirmation requests', async () => {
    const noFile = await api().post(`${importPath()}/preview`).set('Authorization', `Bearer ${token}`);
    expect(noFile.body.error.code).toBe('FILE_REQUIRED');

    const badFile = await eventUpload(Buffer.from('not an xlsx'), 'broken.xlsx');
    expect(badFile.status).toBe(400);

    const stale = await eventUpload(await makeXlsx([['Order ID', 'Name'], ['STALE-1', 'Stale']]));
    await createField({ fieldKey: 'new_schema', fieldName: 'New schema', dataType: 'STRING' });
    const staleConfirm = await asAdmin(token).post(`${importPath()}/confirm`)
      .send({ importId: stale.body.data.importId, confirm: true });
    expect(staleConfirm.body.error.code).toBe('IMPORT_SCHEMA_STALE');

    const expired = await eventUpload(await makeXlsx([['Order ID', 'Name'], ['EXPIRED-1', 'Expired']]));
    await db.update(importPreviews).set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(importPreviews.id, expired.body.data.importId));
    const expiredConfirm = await asAdmin(token).post(`${importPath()}/confirm`)
      .send({ importId: expired.body.data.importId, confirm: true });
    expect(expiredConfirm.body.error.code).toBe('IMPORT_EXPIRED');
    expect((await asAdmin(token).post(`${importPath()}/confirm`)
      .send({ importId: expired.body.data.importId })).status).toBe(422);
    expect(await db.select().from(attendeeImports)).toHaveLength(2);
  });
});

describe('attendee audit and configuration edge cases', () => {
  it('filters audit history by action/entity and paginates results', async () => {
    const first = await createField({ fieldKey: 'audit_a', fieldName: 'Audit A', dataType: 'STRING' });
    const second = await createField({ fieldKey: 'audit_b', fieldName: 'Audit B', dataType: 'STRING' });
    await asAdmin(token).patch(`${fieldPath()}/${first.body.data.id}`).send({ fieldName: 'Audit A updated' });
    await asAdmin(token).post(`${fieldPath()}/${second.body.data.id}/archive`);

    const filtered = await asAdmin(token).get(`${eventPath('audit')}?action=attendee_field.created&page=1&pageSize=1`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.items).toHaveLength(1);
    expect(filtered.body.data.pagination.total).toBe(2);
    const byEntity = await asAdmin(token).get(`${eventPath('audit')}?entityId=${first.body.data.id}`);
    expect(byEntity.body.data.items.every((item: { entityId: string }) => item.entityId === first.body.data.id)).toBe(true);
    const byType = await asAdmin(token).get(`${eventPath('audit')}?entityType=attendee_field`);
    expect(byType.body.data.items).toHaveLength(4);
    expect((await asAdmin(token).get(`${eventPath('audit')}?pageSize=101`)).status).toBe(422);
  });

  it('redacts attendee values and field defaults from audit snapshots and blocks mutation', async () => {
    const field = await createField({
      fieldKey: 'private_note', fieldName: 'Private note', dataType: 'STRING', defaultValue: 'FIELD_DEFAULT_SECRET',
    });
    const attendee = await asAdmin(token).post(attendeePath()).send({
      orderId: 'AUDIT-PRIVATE', name: 'ATTENDEE_NAME_SECRET',
      customValues: { private_note: 'ATTENDEE_VALUE_SECRET' },
    });
    const audit = await asAdmin(token).get(`${eventPath('audit')}?entityId=${field.body.data.id}`);
    const auditJson = JSON.stringify(audit.body.data.items);
    expect(auditJson).not.toContain('FIELD_DEFAULT_SECRET');
    expect(auditJson).not.toContain('ATTENDEE_VALUE_SECRET');
    expect(auditJson).not.toContain('ATTENDEE_NAME_SECRET');
    expect(auditJson).toContain('"hasDefaultValue":true');

    const [row] = await db.select().from(eventAuditLogs)
      .where(eq(eventAuditLogs.entityId, field.body.data.id));
    await expect(db.update(eventAuditLogs).set({ action: 'forged' })
      .where(eq(eventAuditLogs.id, row.id))).rejects.toThrow();
    await expect(db.delete(eventAuditLogs).where(eq(eventAuditLogs.id, row.id))).rejects.toThrow();
    expect(await db.select().from(eventAuditLogs).where(eq(eventAuditLogs.id, row.id))).toHaveLength(1);
    expect((await asAdmin(token).put(`${eventPath('audit')}/${row.id}`).send({ action: 'forged' })).status).toBe(404);
    expect(attendee.status).toBe(201);
  });

  it('archives records from list/detail and restores valid records idempotently', async () => {
    await createField({ fieldKey: 'seat', fieldName: 'Seat', dataType: 'STRING' });
    const attendee = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'ARCHIVE-RESTORE', name: 'Keep history', customValues: { seat: 'A-1' } });
    const removed = await asAdmin(token).delete(`${attendeePath()}/${attendee.body.data.id}`);
    expect(removed.body.data).toMatchObject({ deleted: true, archived: true });
    expect((await asAdmin(token).delete(`${attendeePath()}/${attendee.body.data.id}`)).status).toBe(404);
    expect((await asAdmin(token).get(`${attendeePath()}?orderId=ARCHIVE-RESTORE`)).body.data.pagination.total).toBe(0);
    const archivedList = await asAdmin(token).get(`${attendeePath()}?includeArchived=true&orderId=ARCHIVE-RESTORE`);
    expect(archivedList.status).toBe(200);
    expect(archivedList.body.data.items).toMatchObject([
      { id: attendee.body.data.id, orderId: 'ARCHIVE-RESTORE', archivedAt: expect.any(String) },
    ]);
    expect((await asAdmin(token).get(`${attendeePath()}?includeArchived=maybe`)).status).toBe(422);
    expect((await asAdmin(token).get(`${attendeePath()}/${attendee.body.data.id}`)).status).toBe(404);

    const restored = await asAdmin(token).post(`${attendeePath()}/${attendee.body.data.id}/restore`);
    expect(restored.body.data).toMatchObject({ restored: true, attendee: { customValues: { seat: 'A-1' } } });
    expect((await asAdmin(token).post(`${attendeePath()}/${attendee.body.data.id}/restore`)).body.data.restored).toBe(false);
  });

  it('restores archived fields after validation, preserves values, and versions the schema', async () => {
    const field = await createField({
      fieldKey: 'historical_note', fieldName: 'Historical note', dataType: 'STRING', defaultValue: 'FIELD_DEFAULT_SECRET',
    });
    const attendee = await asAdmin(token).post(attendeePath()).send({
      orderId: 'FIELD-RESTORE-1', name: 'Historical field value',
      customValues: { historical_note: 'ATTENDEE_VALUE_SECRET' },
    });
    await asAdmin(token).post(`${fieldPath()}/${field.body.data.id}/archive`);
    const archivedVersion = (await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion;
    const restored = await asAdmin(token).post(`${fieldPath()}/${field.body.data.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.data).toMatchObject({ fieldKey: 'historical_note', isActive: true });
    expect((await asAdmin(token).get(eventPath('attendee-config'))).body.data.attendeeSchemaVersion)
      .toBe(archivedVersion + 1);
    expect((await asAdmin(token).post(`${fieldPath()}/${field.body.data.id}/restore`)).body.data.isActive).toBe(true);
    const [stored] = await db.select().from(attendees).where(eq(attendees.id, attendee.body.data.id));
    expect(stored.customValues.historical_note).toBe('ATTENDEE_VALUE_SECRET');
    const [definition] = await db.select().from(attendeeFieldDefinitions)
      .where(eq(attendeeFieldDefinitions.id, field.body.data.id));
    expect(definition.fieldKey).toBe('historical_note');
  });

  it('rejects restoring invalid field definitions or fields incompatible with attendee data', async () => {
    const attendee = await asAdmin(token).post(attendeePath())
      .send({ orderId: 'FIELD-RESTORE-INVALID', name: 'Existing attendee' });
    const required = await createField({
      fieldKey: 'required_on_restore', fieldName: 'Required on restore', dataType: 'STRING', isRequired: true,
    });
    await asAdmin(token).post(`${fieldPath()}/${required.body.data.id}/archive`);
    const incompatible = await asAdmin(token).post(`${fieldPath()}/${required.body.data.id}/restore`);
    expect(incompatible.status).toBe(409);
    expect(incompatible.body.error.code).toBe('FIELD_CHANGE_INCOMPATIBLE');

    const select = await createField({
      fieldKey: 'invalid_on_restore', fieldName: 'Invalid on restore', dataType: 'SELECT', options: ['A'],
    });
    await asAdmin(token).post(`${fieldPath()}/${select.body.data.id}/archive`);
    await db.update(attendeeFieldDefinitions).set({ options: [] })
      .where(eq(attendeeFieldDefinitions.id, select.body.data.id));
    const invalidDefinition = await asAdmin(token).post(`${fieldPath()}/${select.body.data.id}/restore`);
    expect(invalidDefinition.status).toBe(409);
    expect(invalidDefinition.body.error.code).toBe('INVALID_FIELD_DEFINITION');

    const invalidName = await createField({
      fieldKey: 'invalid_name_restore', fieldName: 'Invalid name restore', dataType: 'STRING',
    });
    await asAdmin(token).post(`${fieldPath()}/${invalidName.body.data.id}/archive`);
    await db.update(attendeeFieldDefinitions).set({ fieldName: '' })
      .where(eq(attendeeFieldDefinitions.id, invalidName.body.data.id));
    const invalidNameRestore = await asAdmin(token).post(`${fieldPath()}/${invalidName.body.data.id}/restore`);
    expect(invalidNameRestore.status).toBe(409);
    expect(invalidNameRestore.body.error.code).toBe('INVALID_FIELD_DEFINITION');
    expect(attendee.status).toBe(201);
  });
});
