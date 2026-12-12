import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import { attendeeFieldDefinitions, attendees, entries, events } from '../../db/schema';
import { notFound } from '../../utils/app-error';
import { toXlsx, type Column } from '../reports/export';
import { recordEventAudit, type AdminActor } from './event-audit.service';

export const attendeeExportColumns: Column[] = [
  { header: 'Attendee ID', key: 'id', width: 38 },
  { header: 'Order ID', key: 'orderId', width: 18 },
  { header: 'Scan ID', key: 'scanId', width: 14 },
  { header: 'Name', key: 'name', width: 28 },
  { header: 'Company', key: 'company', width: 24 },
  { header: 'Contact Number', key: 'contactNo', width: 18 },
  { header: 'Registration Type', key: 'registrationType', width: 20 },
  { header: 'Email', key: 'email', width: 30 },
  { header: 'Meal Preference', key: 'mealPreference', width: 18 },
  { header: 'Created At', key: 'createdAt', width: 24 },
  { header: 'Updated At', key: 'updatedAt', width: 24 },
  { header: 'Total Entries', key: 'totalEntries', width: 16 },
  { header: 'First Entry Timestamp', key: 'firstEntryAt', width: 24 },
  { header: 'Last Entry Timestamp', key: 'lastEntryAt', width: 24 },
];

const toIso = (value: Date | null | undefined) =>
  value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : '';

export async function getAttendeeExportBuffer(actor?: AdminActor): Promise<Buffer> {
  const rows = await db
    .select({
      id: attendees.id,
      orderId: attendees.orderId,
      scanId: attendees.scanId,
      name: attendees.name,
      company: attendees.company,
      contactNo: attendees.contactNo,
      registrationType: attendees.registrationType,
      email: attendees.email,
      mealPreference: attendees.mealPreference,
      createdAt: attendees.createdAt,
      updatedAt: attendees.updatedAt,
      totalEntries: sql<number>`count(${entries.id})::int`,
      firstEntryAt: sql<Date | null>`min(${entries.scannedAt})`,
      lastEntryAt: sql<Date | null>`max(${entries.scannedAt})`,
    })
    .from(attendees)
    .leftJoin(entries, sql`${entries.attendeeId} = ${attendees.id}`)
    .groupBy(attendees.id)
    .orderBy(asc(attendees.orderId));

  const buffer = await toXlsx(attendeeExportColumns, rows.map((row) => ({
    ...row,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    firstEntryAt: toIso(row.firstEntryAt),
    lastEntryAt: toIso(row.lastEntryAt),
  })), 'Attendees');
  if (actor) {
    const eventCounts = await db.select({
      eventId: attendees.eventId,
      rowCount: sql<number>`count(*)::int`,
    }).from(attendees).groupBy(attendees.eventId);
    await db.transaction(async (tx) => {
      for (const event of eventCounts) {
        await recordEventAudit(tx, event.eventId, actor, 'attendee_export.legacy_downloaded', 'attendee_export',
          null, null, { includeArchived: true, rowCount: event.rowCount, fields: 'legacy_static' });
      }
    });
  }
  return buffer;
}

function exportValue(value: unknown): string | number | boolean {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.join('; ');
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  return JSON.stringify(value);
}

export async function getEventAttendeeExport(
  eventId: string,
  includeArchivedAttendees: boolean,
  includeArchivedFields: boolean,
  actor: AdminActor,
) {
  const { eventName, fields, rows } = await db.transaction(async (tx) => {
    const [event] = await tx.select({ eventName: events.eventName }).from(events)
      .where(eq(events.id, eventId)).for('share');
    if (!event) throw notFound('Event');

    const fieldConditions = [eq(attendeeFieldDefinitions.eventId, eventId)];
    if (!includeArchivedFields) fieldConditions.push(eq(attendeeFieldDefinitions.isActive, true));
    const fields = await tx.select().from(attendeeFieldDefinitions).where(and(...fieldConditions))
      .orderBy(asc(attendeeFieldDefinitions.displayOrder), asc(attendeeFieldDefinitions.fieldKey));
    const attendeeConditions = [eq(attendees.eventId, eventId)];
    if (!includeArchivedAttendees) attendeeConditions.push(isNull(attendees.archivedAt));
    const rows = await tx.select().from(attendees).where(and(...attendeeConditions))
      .orderBy(asc(attendees.orderId));
    return { eventName: event.eventName, fields, rows };
  });

  const columns: Column[] = [
    { header: 'Attendee ID', key: 'id', width: 38 },
    { header: 'Order ID', key: 'orderId', width: 24 },
    { header: 'Scan ID', key: 'scanId', width: 14 },
    { header: 'Name', key: 'name', width: 30 },
    { header: 'Archived At', key: 'archivedAt', width: 24 },
    ...fields.map((field) => ({
      header: field.fieldName,
      key: `custom_${field.fieldKey}`,
      width: Math.min(40, Math.max(16, field.fieldName.length + 4)),
    })),
  ];
  const exportRows = rows.map((row) => ({
    id: row.id,
    orderId: row.orderId,
    scanId: row.scanId,
    name: row.name,
    archivedAt: row.archivedAt?.toISOString() ?? '',
    ...Object.fromEntries(fields.map((field) => [
      `custom_${field.fieldKey}`,
      exportValue(row.customValues[field.fieldKey]),
    ])),
  }));
  const buffer = await toXlsx(columns, exportRows, 'Attendees');
  await db.transaction(async (tx) => {
    await recordEventAudit(tx, eventId, actor, 'attendee_export.downloaded', 'attendee_export', null,
      null, {
        includeArchivedAttendees, includeArchivedFields,
        rowCount: rows.length, fieldKeys: fields.map((field) => field.fieldKey),
      });
  });
  return { buffer, eventName, rowCount: rows.length };
}
