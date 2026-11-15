/**
 * Production-safe seed: the KRATU event (INACTIVE) and 20 counters with random initial passwords.
 * Idempotent: existing event / counters are left untouched. NO attendees are created.
 * Plaintext passwords are written ONCE to a local, git-ignored CSV (mode 0600) and never to the DB or logs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { closeDb, db } from '../config/database';
import { counters, events } from './schema';
import { generatePassword, hashPassword } from '../utils/passwords';

const COUNT = 20;
const pad = (n: number) => String(n).padStart(2, '0');

async function main() {
  const existingEvent = await db.select({ id: events.id }).from(events).limit(1);
  if (existingEvent.length === 0) {
    await db.insert(events).values({ eventName: 'KRATU', day1Date: '2026-11-20', day2Date: '2026-11-21', timezone: 'Asia/Kolkata', status: 'INACTIVE' });
    console.log('Seeded event KRATU (INACTIVE).');
  } else console.log('Event already exists; skipped.');

  const existing = new Set((await db.select({ c: counters.counterId }).from(counters)).map((r) => r.c));
  const creds: string[] = ['counter_id,device_id,login_id,password,assigned_operator'];
  let created = 0;
  for (let i = 1; i <= COUNT; i++) {
    const counterId = `COUNTER_${pad(i)}`;
    if (existing.has(counterId)) continue;
    const password = generatePassword(16);
    const row = { counterId, deviceId: `DEVICE_${pad(i)}`, loginId: `COUNTER_LOGIN_${pad(i)}`, assignedOperator: `Operator ${i}` };
    await db.insert(counters).values({ ...row, passwordHash: await hashPassword(password), assignedEventDays: ['DAY_1', 'DAY_2'], isEnabled: true, liveStatus: 'INACTIVE' });
    creds.push([row.counterId, row.deviceId, row.loginId, password, row.assignedOperator].join(','));
    created++;
  }
  if (created > 0) {
    const dir = path.resolve(process.cwd(), 'seed-output');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `counter-credentials-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`);
    fs.writeFileSync(file, creds.join('\n') + '\n', { mode: 0o600 });
    console.log(`Seeded ${created} counters. Initial credentials written to: ${file}`);
    console.log('Distribute each password to its operator over a secure channel, then delete the file. Reset via POST /api/v1/admin/counters/:id/reset-password.');
  } else console.log('All counters already exist; nothing created.');
  await closeDb();
}

main().catch((e) => { console.error(e); process.exit(1); });
