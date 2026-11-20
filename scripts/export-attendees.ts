import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { asc, sql } from 'drizzle-orm';
import ExcelJS from 'exceljs';
import { closeDb, db } from '../src/config/database';
import { attendees, entries } from '../src/db/schema';

const outputArg = process.argv[2];
const outputPath = outputArg
  ? path.resolve(outputArg)
  : path.resolve(process.cwd(), 'exports', `attendees-${new Date().toISOString().slice(0, 10)}.xlsx`);

const toIso = (value: Date | string | null | undefined) => {
  if (!value) return '';
  if (value instanceof Date) return value.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
};

async function main() {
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

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'KRATU Check-in';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet('Attendees');
  sheet.columns = [
    { header: 'Attendee ID', key: 'id', width: 38 },
    { header: 'Order ID', key: 'orderId', width: 18 },
    { header: 'Name', key: 'name', width: 28 },
    { header: 'Company', key: 'company', width: 24 },
    { header: 'Contact No.', key: 'contactNo', width: 18 },
    { header: 'Registration Type', key: 'registrationType', width: 20 },
    { header: 'Email', key: 'email', width: 30 },
    { header: 'Meal Preference', key: 'mealPreference', width: 18 },
    { header: 'Created At', key: 'createdAt', width: 24 },
    { header: 'Updated At', key: 'updatedAt', width: 24 },
    { header: 'Day 1 Entries', key: 'day1Entries', width: 16 },
    { header: 'Day 2 Entries', key: 'day2Entries', width: 16 },
    { header: 'Total Entries', key: 'totalEntries', width: 16 },
    { header: 'First Entry', key: 'firstEntryAt', width: 24 },
    { header: 'Last Entry', key: 'lastEntryAt', width: 24 },
  ];
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.getRow(1).font = { bold: true };

  for (const row of rows) {
    sheet.addRow({
      ...row,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      firstEntryAt: toIso(row.firstEntryAt),
      lastEntryAt: toIso(row.lastEntryAt),
    });
  }

  sheet.autoFilter = {
    from: 'A1',
    to: `O${Math.max(1, rows.length + 1)}`,
  };

  await workbook.xlsx.writeFile(outputPath);
  console.log(`Exported ${rows.length} attendee(s) to ${outputPath}`);
}

main()
  .catch((error) => {
    console.error('Attendee export failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb().catch(() => undefined);
  });
