import { asc, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import { attendees, entries } from '../../db/schema';
import { toXlsx, type Column } from '../reports/export';

export const attendeeExportColumns: Column[] = [
  { header: 'Attendee ID', key: 'id', width: 38 },
  { header: 'Order ID', key: 'orderId', width: 18 },
  { header: 'Name', key: 'name', width: 28 },
  { header: 'Company', key: 'company', width: 24 },
  { header: 'Contact Number', key: 'contactNo', width: 18 },
  { header: 'Registration Type', key: 'registrationType', width: 20 },
  { header: 'Email', key: 'email', width: 30 },
  { header: 'Meal Preference', key: 'mealPreference', width: 18 },
  { header: 'Created At', key: 'createdAt', width: 24 },
  { header: 'Updated At', key: 'updatedAt', width: 24 },
  { header: 'Day 1 Entries', key: 'day1Entries', width: 16 },
  { header: 'Day 2 Entries', key: 'day2Entries', width: 16 },
  { header: 'Total Entries', key: 'totalEntries', width: 16 },
  { header: 'First Entry Timestamp', key: 'firstEntryAt', width: 24 },
  { header: 'Last Entry Timestamp', key: 'lastEntryAt', width: 24 },
];

const toIso = (value: Date | null | undefined) =>
  value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : '';

export async function getAttendeeExportBuffer(): Promise<Buffer> {
  const rows = await db
    .select({
      id: attendees.id,
      orderId: attendees.orderId,
      name: attendees.name,
      company: attendees.company,
      contactNo: attendees.contactNo,
      registrationType: attendees.registrationType,
      email: attendees.email,
      mealPreference: attendees.mealPreference,
      createdAt: attendees.createdAt,
      updatedAt: attendees.updatedAt,
      totalEntries: sql<number>`count(${entries.id})::int`,
      day1Entries: sql<number>`count(${entries.id}) filter (where ${entries.eventDay} = 'DAY_1')::int`,
      day2Entries: sql<number>`count(${entries.id}) filter (where ${entries.eventDay} = 'DAY_2')::int`,
      firstEntryAt: sql<Date | null>`min(${entries.scannedAt})`,
      lastEntryAt: sql<Date | null>`max(${entries.scannedAt})`,
    })
    .from(attendees)
    .leftJoin(entries, sql`${entries.attendeeId} = ${attendees.id}`)
    .groupBy(attendees.id)
    .orderBy(asc(attendees.orderId));

  return toXlsx(attendeeExportColumns, rows.map((row) => ({
    ...row,
    createdAt: toIso(row.createdAt),
    updatedAt: toIso(row.updatedAt),
    firstEntryAt: toIso(row.firstEntryAt),
    lastEntryAt: toIso(row.lastEntryAt),
  })), 'Attendees');
}
