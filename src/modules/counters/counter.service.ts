import { and, count, desc, asc, eq, gt, ilike, or, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import { checkinAttempts, counterSessions, counters, entries, type Counter } from '../../db/schema';
import { conflict, notFound } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { pgConstraint, isUniqueViolation } from '../../utils/db-errors';
import { offsetOf, pageResult } from '../../utils/pagination';
import { hashPassword } from '../../utils/passwords';
import { attemptDto, entryDto } from '../audit/audit.dto';
import { getEvent, getEventById } from '../events/event.service';
import { endSessions, lockCounter, refreshLiveStatus } from '../sessions/session.service';
import { toCounterDto } from './counter.dto';

function translateUnique(err: unknown): never {
  if (isUniqueViolation(err)) {
    const c = pgConstraint(err) ?? '';
    const field = c.includes('login') ? 'Login ID' : 'Counter ID';
    throw conflict(`${field} is already in use`, 'DUPLICATE_COUNTER_FIELD');
  }
  throw err;
}

const hasActiveSession = (now: Date) =>
  sql<boolean>`EXISTS (SELECT 1 FROM counter_sessions s WHERE s.counter_id = ${counters.id} AND s.status = 'ACTIVE' AND s.expires_at > ${now})`;
const effectiveLiveStatus = (now: Date) =>
  sql<'ACTIVE' | 'INACTIVE'>`CASE WHEN ${hasActiveSession(now)} THEN 'ACTIVE' ELSE 'INACTIVE' END`;
const activeSessionCount = (now: Date) =>
  sql<number>`(SELECT count(*)::int FROM counter_sessions s WHERE s.counter_id = ${counters.id} AND s.status = 'ACTIVE' AND s.expires_at > ${now})`;
const lastLoginAt = sql<Date | null>`(SELECT max(s.login_at) FROM counter_sessions s WHERE s.counter_id = ${counters.id})`;

export async function createCounter(input: {
  eventId: string; counterId: string; loginId: string; password: string; assignedOperator: string;
  isEnabled: boolean; allowMultipleSessions: boolean;
}) {
  const { password, ...rest } = input;
  try {
    await getEventById(input.eventId);
    const [row] = await db.insert(counters).values({ ...rest, passwordHash: await hashPassword(password) }).returning();
    return toCounterDto(row, { activeSessions: 0 });
  } catch (err) { return translateUnique(err); }
}

export async function listCounters(q: {
  page: number; pageSize: number; q?: string; isEnabled?: 'true' | 'false'; liveStatus?: 'ACTIVE' | 'INACTIVE';
  sortBy: 'counterId' | 'assignedOperator' | 'createdAt'; sortOrder: 'asc' | 'desc';
}) {
  const now = clock.now();
  const conds = [];
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, '\\$&')}%`;
    conds.push(or(ilike(counters.counterId, like), ilike(counters.loginId, like), ilike(counters.assignedOperator, like)));
  }
  if (q.isEnabled) conds.push(eq(counters.isEnabled, q.isEnabled === 'true'));
  if (q.liveStatus === 'ACTIVE') conds.push(hasActiveSession(now));
  if (q.liveStatus === 'INACTIVE') conds.push(sql`NOT ${hasActiveSession(now)}`);
  const where = conds.length ? and(...conds) : undefined;
  const col = { counterId: counters.counterId, assignedOperator: counters.assignedOperator, createdAt: counters.createdAt }[q.sortBy];
  const [rows, [{ total }], [stats]] = await Promise.all([
    db.select({ c: counters, activeSessions: activeSessionCount(now), lastLoginAt, liveStatus: effectiveLiveStatus(now) })
      .from(counters).where(where).orderBy(q.sortOrder === 'asc' ? asc(col) : desc(col))
      .limit(q.pageSize).offset(offsetOf(q.page, q.pageSize)),
    db.select({ total: count() }).from(counters).where(where),
    db.select({
      active: sql<number>`count(*) filter (where ${hasActiveSession(now)})::int`,
      inactive: sql<number>`count(*) filter (where not ${hasActiveSession(now)})::int`,
      enabled: sql<number>`count(*) filter (where ${counters.isEnabled})::int`,
      disabled: sql<number>`count(*) filter (where not ${counters.isEnabled})::int`,
    }).from(counters),
  ]);
  return {
    ...pageResult(rows.map((r) => toCounterDto({ ...r.c, liveStatus: r.liveStatus }, { activeSessions: r.activeSessions, lastLoginAt: r.lastLoginAt })), total, q.page, q.pageSize),
    summary: stats,
  };
}

export async function getCounterOr404(id: string): Promise<Counter> {
  const [c] = await db.select().from(counters).where(eq(counters.id, id));
  if (!c) throw notFound('Counter');
  return c;
}

export async function getCounterDetails(id: string) {
  const c = await getCounterOr404(id);
  const now = clock.now();
  const [[s], [last], [{ entryCount }]] = await Promise.all([
    db.select({ n: activeSessionCount(now) }).from(counters).where(eq(counters.id, id)),
    db.select().from(counterSessions).where(eq(counterSessions.counterId, id)).orderBy(desc(counterSessions.loginAt)).limit(1),
    db.select({ entryCount: count() }).from(entries).where(eq(entries.counterId, id)),
  ]);
  return toCounterDto({ ...c, liveStatus: s.n > 0 ? 'ACTIVE' : 'INACTIVE' }, {
    activeSessions: s.n, totalEntries: entryCount,
    lastLoginAt: last?.loginAt ?? null, lastLogoutAt: last?.logoutAt ?? null, lastActivityAt: last?.lastActivityAt ?? null,
  });
}

export async function updateCounter(id: string, input: Partial<{
  eventId: string; counterId: string; loginId: string; assignedOperator: string;
  allowMultipleSessions: boolean;
}>) {
  try {
    const row = await db.transaction(async (tx) => {
      const current = await lockCounter(tx, id);
      if (!current) throw notFound('Counter');
      if (input.eventId && input.eventId !== current.eventId) {
        await getEventById(input.eventId, tx);
        const [active] = await tx.select({ id: counterSessions.id }).from(counterSessions)
          .where(and(eq(counterSessions.counterId, id), eq(counterSessions.status, 'ACTIVE'), gt(counterSessions.expiresAt, clock.now())))
          .limit(1);
        if (active) throw conflict('Counter cannot be reassigned while an active session exists', 'COUNTER_SESSION_ACTIVE');
      }
      const [updated] = await tx.update(counters).set(input).where(eq(counters.id, id)).returning();
      return updated;
    });
    return toCounterDto(row);
  } catch (err) { return translateUnique(err); }
}

/** Disabling overrides any live session: sessions are revoked in the same transaction. */
export async function setCounterEnabled(id: string, isEnabled: boolean) {
  const row = await db.transaction(async (tx) => {
    const locked = await lockCounter(tx, id);
    if (!locked) throw notFound('Counter');
    const [r] = await tx.update(counters).set({ isEnabled }).where(eq(counters.id, id)).returning();
    let revoked = 0;
    if (!isEnabled) revoked = (await endSessions(tx, id, { reason: 'COUNTER_DISABLED' })).length;
    await refreshLiveStatus(tx, id);
    const [fresh] = await tx.select().from(counters).where(eq(counters.id, id));
    return { counter: fresh ?? r, revoked };
  });
  return { ...toCounterDto(row.counter), sessionsRevoked: row.revoked };
}

export async function resetCounterPassword(id: string, password: string) {
  await getCounterOr404(id);
  const hash = await hashPassword(password);
  await db.transaction(async (tx) => {
    await lockCounter(tx, id);
    await tx.update(counters).set({ passwordHash: hash }).where(eq(counters.id, id));
    await endSessions(tx, id, { reason: 'PASSWORD_RESET' });
    await refreshLiveStatus(tx, id);
  });
  return { passwordReset: true };
}

export async function counterActivity(id: string, q: { type: 'all' | 'sessions' | 'entries' | 'attempts'; page: number; pageSize: number }) {
  const c = await getCounterOr404(id);
  const tz = (await getEventById(c.eventId)).timezone;
  const off = offsetOf(q.page, q.pageSize);
  const want = (t: string) => q.type === 'all' || q.type === t;
  const out: Record<string, unknown> = { counter: toCounterDto(c) };
  if (want('sessions')) {
    const [rows, [{ n }]] = await Promise.all([
      db.select().from(counterSessions).where(eq(counterSessions.counterId, id)).orderBy(desc(counterSessions.loginAt)).limit(q.pageSize).offset(off),
      db.select({ n: count() }).from(counterSessions).where(eq(counterSessions.counterId, id)),
    ]);
    out.sessions = pageResult(rows.map((s) => ({
      id: s.id, status: s.status, operator: s.operatorNameSnapshot, loginIp: s.loginIp,
      loginAt: s.loginAt, lastActivityAt: s.lastActivityAt, expiresAt: s.expiresAt, logoutAt: s.logoutAt, endReason: s.endReason,
    })), n, q.page, q.pageSize);
  }
  if (want('entries')) {
    const [rows, [{ n }]] = await Promise.all([
      db.select().from(entries).where(eq(entries.counterId, id)).orderBy(desc(entries.scannedAt)).limit(q.pageSize).offset(off),
      db.select({ n: count() }).from(entries).where(eq(entries.counterId, id)),
    ]);
    out.entries = pageResult(rows.map((e) => entryDto(e, tz)), n, q.page, q.pageSize);
  }
  if (want('attempts')) {
    const [rows, [{ n }]] = await Promise.all([
      db.select().from(checkinAttempts).where(eq(checkinAttempts.counterId, id)).orderBy(desc(checkinAttempts.attemptedAt)).limit(q.pageSize).offset(off),
      db.select({ n: count() }).from(checkinAttempts).where(eq(checkinAttempts.counterId, id)),
    ]);
    out.attempts = pageResult(rows.map((a) => attemptDto(a, tz)), n, q.page, q.pageSize);
  }
  return out;
}
