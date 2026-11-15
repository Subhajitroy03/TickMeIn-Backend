import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.RATE_LIMIT_CHECKIN_PER_MIN = '3';
  process.env.RATE_LIMIT_LOGIN_MAX = '3';
});

import { db } from '../src/config/database';
import { checkinAttempts, entries } from '../src/db/schema';
import { activeDay1Fixture, api, scan } from './helpers';

let token: string;
beforeEach(async () => { ({ token } = await activeDay1Fixture()); });

describe('shared (Postgres-backed) rate limiting', () => {
  it('limits scans per counter, audits RATE_LIMITED, and never creates an entry for a limited scan', async () => {
    const rs = [];
    for (let i = 0; i < 5; i++) rs.push(await scan(token, 'KRATU-00001', `rl-key-${i}-abcdef`));
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201, 429, 429]);
    expect(rs[3].body.error.code).toBe('RATE_LIMITED');
    expect(rs[3].headers['retry-after']).toBeTruthy();
    expect(await db.select().from(entries)).toHaveLength(3);
    expect((await db.select().from(checkinAttempts)).filter((a) => a.status === 'RATE_LIMITED')).toHaveLength(2);
  });

  it('limits repeated failed logins', async () => {
    const out = [];
    for (let i = 0; i < 5; i++) out.push((await api().post('/api/v1/auth/admin/login').send({ email: 'admin@kratu.test', password: 'wrong-wrong' })).status);
    expect(out).toEqual([401, 401, 401, 429, 429]);
  });
});
