/** DEVELOPMENT ONLY: demo attendees. Refuses to run with NODE_ENV=production. */
import { closeDb, db } from '../config/database';
import { env } from '../config/env';
import { attendees, eventOrderIds } from './schema';
import { and, eq } from 'drizzle-orm';
import { getEvent } from '../modules/events/event.service';
import { generateScanId } from '../utils/scan-id';

async function main() {
  if (env.isProd) throw new Error('Refusing to seed demo attendees in production');
  const event = await getEvent();
  const types = ['VIP', 'Delegate', 'Speaker', 'Student'];
  const rows = Array.from({ length: 25 }, (_, i) => ({
    orderId: `EVENT-${String(i + 1).padStart(5, '0')}`,
    name: `Demo Attendee ${i + 1}`,
    company: i % 3 === 0 ? null : `Demo Company ${(i % 5) + 1}`,
    contactNo: `98765${String(10000 + i)}`,
    registrationType: types[i % types.length],
    email: `demo${i + 1}@example.com`,
    mealPreference: i % 2 === 0 ? 'VEG' : 'NON_VEG',
  }));
  const res = await db.transaction(async (tx) => {
    let inserted = 0;
    for (const row of rows) {
      const [registry] = await tx.select().from(eventOrderIds)
        .where(and(eq(eventOrderIds.eventId, event.id), eq(eventOrderIds.orderId, row.orderId))).for('update');
      if (registry?.state === 'ASSIGNED' || registry?.state === 'VOID') continue;
      if (registry?.state === 'RESERVED') {
        await tx.update(eventOrderIds).set({ state: 'ASSIGNED' })
          .where(and(eq(eventOrderIds.eventId, event.id), eq(eventOrderIds.orderId, row.orderId)));
      } else {
        await tx.insert(eventOrderIds).values({ eventId: event.id, orderId: row.orderId, state: 'ASSIGNED' });
      }
      const [created] = await tx.insert(attendees).values({
        ...row, eventId: event.id, scanId: generateScanId(),
        customValues: {
          company: row.company, contact_no: row.contactNo, registration_type: row.registrationType,
          email: row.email, meal_preference: row.mealPreference,
        },
      }).returning({ id: attendees.id });
      if (created) inserted++;
    }
    return Array.from({ length: inserted });
  });
  console.log(`Inserted ${res.length} demo attendees (${rows.length - res.length} already existed).`);
  await closeDb();
}

main().catch((e) => { console.error(e); process.exit(1); });
