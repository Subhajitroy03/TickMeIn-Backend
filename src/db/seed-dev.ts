/** DEVELOPMENT ONLY: demo attendees. Refuses to run with NODE_ENV=production. */
import { closeDb, db } from '../config/database';
import { env } from '../config/env';
import { attendees } from './schema';

async function main() {
  if (env.isProd) throw new Error('Refusing to seed demo attendees in production');
  const types = ['VIP', 'Delegate', 'Speaker', 'Student'];
  const rows = Array.from({ length: 25 }, (_, i) => ({
    orderId: `KRATU-${String(i + 1).padStart(5, '0')}`,
    name: `Demo Attendee ${i + 1}`,
    company: i % 3 === 0 ? null : `Demo Company ${(i % 5) + 1}`,
    contactNo: `98765${String(10000 + i)}`,
    registrationType: types[i % types.length],
    email: `demo${i + 1}@example.com`,
    mealPreference: i % 2 === 0 ? 'VEG' : 'NON_VEG',
  }));
  const res = await db.insert(attendees).values(rows).onConflictDoNothing({ target: attendees.orderId }).returning({ id: attendees.id });
  console.log(`Inserted ${res.length} demo attendees (${rows.length - res.length} already existed).`);
  await closeDb();
}

main().catch((e) => { console.error(e); process.exit(1); });
