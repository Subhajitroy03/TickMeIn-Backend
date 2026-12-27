import ExcelJS from 'exceljs';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../src/config/database';
import { attendeeFieldDefinitions, attendees, eventAuditLogs } from '../src/db/schema';
import { adminToken, api, asAdmin, makeAttendee, resetDb, seedEvent } from './helpers';

let token: string;
let eventId: string;

beforeEach(async () => {
  await resetDb();
  eventId = (await seedEvent()).id;
  token = await adminToken();
});

async function downloadXlsx(url: string) {
  return asAdmin(token).get(url).buffer(true)
    .parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    });
}

describe('event-scoped attendee export', () => {
  it('controls archived attendees and fields independently in event exports', async () => {
    await db.insert(attendeeFieldDefinitions).values([
      { eventId, fieldKey: 'diet', fieldName: 'Diet', dataType: 'STRING', displayOrder: 1 },
      { eventId, fieldKey: 'old_note', fieldName: 'Old note', dataType: 'STRING', displayOrder: 2, isActive: false },
    ]);
    await makeAttendee('ACTIVE-1', {
      eventId, customValues: { diet: 'VEG', old_note: 'keep this' },
    });
    const archived = await makeAttendee('ARCHIVED-1', {
      eventId, customValues: { diet: 'NON_VEG', old_note: 'archived value' },
    });
    await asAdmin(token).delete(`/api/v1/admin/events/${eventId}/attendees/${archived.id}`);

    const activeResponse = await downloadXlsx(`/api/v1/admin/events/${eventId}/attendees/export`);
    expect(activeResponse.status).toBe(200);
    expect(activeResponse.headers['content-type']).toMatch(/spreadsheetml/);
    const activeWorkbook = new ExcelJS.Workbook();
    await activeWorkbook.xlsx.load(activeResponse.body as ExcelJS.Buffer);
    const activeSheet = activeWorkbook.worksheets[0];
    expect(activeSheet.getCell(1, 3).value).toBe('Scan ID');
    expect(activeSheet.getCell(1, 5).value).toBe('Archived At');
    expect(activeSheet.getCell(1, 6).value).toBe('Diet');
    expect(activeSheet.columnCount).toBe(6);
    expect(activeSheet.rowCount).toBe(2);
    expect(activeSheet.getCell(2, 6).value).toBe('VEG');

    const archivedAttendees = await downloadXlsx(
      `/api/v1/admin/events/${eventId}/attendees/export?includeArchivedAttendees=true`,
    );
    const attendeesWorkbook = new ExcelJS.Workbook();
    await attendeesWorkbook.xlsx.load(archivedAttendees.body as ExcelJS.Buffer);
    expect(attendeesWorkbook.worksheets[0].rowCount).toBe(3);
    expect(attendeesWorkbook.worksheets[0].columnCount).toBe(6);

    const archivedFields = await downloadXlsx(
      `/api/v1/admin/events/${eventId}/attendees/export?includeArchivedFields=true`,
    );
    const fieldsWorkbook = new ExcelJS.Workbook();
    await fieldsWorkbook.xlsx.load(archivedFields.body as ExcelJS.Buffer);
    expect(fieldsWorkbook.worksheets[0].rowCount).toBe(2);
    expect(fieldsWorkbook.worksheets[0].getCell(1, 7).value).toBe('Old note');
    expect(fieldsWorkbook.worksheets[0].getCell(2, 7).value).toBe('keep this');

    const allResponse = await downloadXlsx(
      `/api/v1/admin/events/${eventId}/attendees/export?includeArchivedAttendees=true&includeArchivedFields=true`,
    );
    const allWorkbook = new ExcelJS.Workbook();
    await allWorkbook.xlsx.load(allResponse.body as ExcelJS.Buffer);
    const allSheet = allWorkbook.worksheets[0];
    expect(allSheet.getCell(1, 7).value).toBe('Old note');
    expect(allSheet.rowCount).toBe(3);
    expect(allSheet.getCell(3, 7).value).toBe('archived value');

    const auditRows = await db.select().from(eventAuditLogs)
      .where(eq(eventAuditLogs.action, 'attendee_export.downloaded'));
    expect(auditRows).toHaveLength(4);
    expect((await asAdmin(token).get(`/api/v1/admin/events/${eventId}/attendees/export?includeArchived=true`)).status)
      .toBe(422);
  });
});

describe('attendee restore and event audit history', () => {
  it('restores an archived attendee without replacing its values and exposes the audit trail', async () => {
    await db.insert(attendeeFieldDefinitions).values({
      eventId, fieldKey: 'seat', fieldName: 'Seat', dataType: 'STRING',
    });
    const attendee = await makeAttendee('RESTORE-1', {
      eventId, customValues: { seat: 'A-12', retired_value: 'preserved' },
    });
    await asAdmin(token).delete(`/api/v1/admin/events/${eventId}/attendees/${attendee.id}`);
    expect((await asAdmin(token).get(`/api/v1/admin/events/${eventId}/attendees/${attendee.id}`)).status).toBe(404);

    const restored = await asAdmin(token).post(`/api/v1/admin/events/${eventId}/attendees/${attendee.id}/restore`);
    expect(restored.status).toBe(200);
    expect(restored.body.data).toMatchObject({
      restored: true,
      attendee: { id: attendee.id, customValues: { seat: 'A-12', retired_value: 'preserved' }, archivedAt: null },
    });
    const repeated = await asAdmin(token).post(`/api/v1/admin/events/${eventId}/attendees/${attendee.id}/restore`);
    expect(repeated.body.data.restored).toBe(false);

    const history = await asAdmin(token).get(`/api/v1/admin/events/${eventId}/audit?action=attendee.restored`);
    expect(history.status).toBe(200);
    expect(history.body.data).toMatchObject({
      items: [{ action: 'attendee.restored', entityId: attendee.id }],
      pagination: { total: 1 },
    });
  });

  it('does not restore attendees that no longer satisfy required active fields', async () => {
    await db.insert(attendeeFieldDefinitions).values({
      eventId, fieldKey: 'required_code', fieldName: 'Required code', dataType: 'STRING', isRequired: true,
    });
    const attendee = await makeAttendee('RESTORE-INVALID', { eventId, customValues: {} });
    await asAdmin(token).delete(`/api/v1/admin/events/${eventId}/attendees/${attendee.id}`);

    const response = await asAdmin(token).post(`/api/v1/admin/events/${eventId}/attendees/${attendee.id}/restore`);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe('INVALID_ATTENDEE_FIELDS');
    const [unchanged] = await db.select().from(attendees);
    expect(unchanged.archivedAt).not.toBeNull();
  });
});

describe('legacy attendee API deprecation', () => {
  it('marks legacy attendee and export responses as deprecated', async () => {
    const attendee = await makeAttendee('LEGACY-ARCHIVE', { eventId });
    const attendeeResponse = await asAdmin(token).get('/api/v1/admin/attendees');
    expect(attendeeResponse.status).toBe(200);
    expect(attendeeResponse.headers.deprecation).toBe('true');

    const archivedResponse = await asAdmin(token).delete(`/api/v1/admin/attendees/${attendee.id}`);
    expect(archivedResponse.status).toBe(200);
    expect(archivedResponse.headers.deprecation).toBe('true');

    const exportResponse = await asAdmin(token).get('/api/v1/admin/export/attendees');
    expect(exportResponse.status).toBe(200);
    expect(exportResponse.headers.deprecation).toBe('true');
    const auditRows = await db.select().from(eventAuditLogs)
      .where(eq(eventAuditLogs.eventId, eventId));
    expect(auditRows.map((row) => row.action)).toContain('attendee.archived');
    expect(auditRows.map((row) => row.action)).toContain('attendee_export.legacy_downloaded');
  });
});
