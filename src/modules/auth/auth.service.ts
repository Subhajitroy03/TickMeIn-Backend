import crypto from 'node:crypto';
import { and, eq, gt } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { db } from '../../config/database';
import { env } from '../../config/env';
import { counterSessions, counters, moderators, type Counter, type CounterSession, type Moderator } from '../../db/schema';
import { JWT_ISSUER } from '../../middleware/authenticate';
import { AppError, unauthorized } from '../../utils/app-error';
import { clock } from '../../utils/clock';
import { DUMMY_HASH, verifyPassword } from '../../utils/passwords';
import { parseDurationMs } from '../../utils/time';
import { toCounterDto } from '../counters/counter.dto';
import { getEvent, toEventDto } from '../events/event.service';
import { endSessions, expireCounterSessions, lockCounter, refreshLiveStatus } from '../sessions/session.service';

export async function adminLogin(input: { email: string; password: string }) {
  const email = input.email.toLowerCase();
  const emailOk = email === env.ADMIN_EMAIL.toLowerCase();
  // Always run bcrypt so timing does not reveal whether the email matched.
  const passOk = await verifyPassword(input.password, env.ADMIN_PASSWORD_HASH);
  if (emailOk && passOk) {
    const exp = Math.floor((clock.now().getTime() + parseDurationMs(env.ADMIN_JWT_EXPIRES_IN)) / 1000);
    const token = jwt.sign({ role: 'admin', exp }, env.JWT_SECRET, {
      algorithm: 'HS256', issuer: JWT_ISSUER, subject: env.ADMIN_EMAIL.toLowerCase(), jwtid: crypto.randomUUID(),
    });
    return { token, tokenType: 'Bearer', expiresAt: new Date(exp * 1000), admin: { email: env.ADMIN_EMAIL.toLowerCase(), role: 'admin' } };
  }

  const [moderator] = await db.select().from(moderators).where(eq(moderators.email, email)).limit(1);
  const moderatorPassOk = await verifyPassword(input.password, moderator?.passwordHash ?? DUMMY_HASH);
  if (!moderator || !moderatorPassOk) throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  // exp is derived from the app clock (same clock the guards use), not from jsonwebtoken's wall clock.
  const exp = Math.floor((clock.now().getTime() + parseDurationMs(env.ADMIN_JWT_EXPIRES_IN)) / 1000);
  const token = jwt.sign({ role: 'moderator', exp }, env.JWT_SECRET, {
    algorithm: 'HS256', issuer: JWT_ISSUER, subject: moderator.id, jwtid: crypto.randomUUID(),
  });
  return { token, tokenType: 'Bearer', expiresAt: new Date(exp * 1000), admin: { email: moderator.email, role: 'moderator' } };
}

export async function moderatorProfile(moderatorId: string): Promise<Pick<Moderator, 'id' | 'email' | 'role'>> {
  const [moderator] = await db.select({
    id: moderators.id, email: moderators.email, role: moderators.role,
  }).from(moderators).where(eq(moderators.id, moderatorId)).limit(1);
  if (!moderator) throw unauthorized('Invalid or malformed token', 'INVALID_TOKEN');
  return moderator;
}

const sessionInfo = (s: CounterSession) => ({
  id: s.id, loginAt: s.loginAt, lastActivityAt: s.lastActivityAt, expiresAt: s.expiresAt,
  expiresInSeconds: Math.max(0, Math.floor((s.expiresAt.getTime() - clock.now().getTime()) / 1000)),
});

export async function counterLogin(loginId: string, password: string, ip?: string) {
  const [found] = await db.select().from(counters).where(eq(counters.loginId, loginId)).limit(1);
  const passOk = await verifyPassword(password, found?.passwordHash ?? DUMMY_HASH);
  if (!found || !passOk) throw unauthorized('Invalid login ID or password', 'INVALID_CREDENTIALS');
  if (!found.isEnabled) throw new AppError(403, 'COUNTER_DISABLED', 'This counter has been disabled by the administrator');

  const now = clock.now();
  const expiresAt = new Date(now.getTime() + env.COUNTER_SESSION_TTL_HOURS * 3600_000);
  const jti = crypto.randomUUID();

  const { counter, session } = await db.transaction(async (tx) => {
    const c = await lockCounter(tx, found.id); // serializes concurrent logins for the same counter
    if (!c.isEnabled) throw new AppError(403, 'COUNTER_DISABLED', 'This counter has been disabled by the administrator');
    await expireCounterSessions(tx, c.id, now);
    const live = await tx.select({ id: counterSessions.id }).from(counterSessions)
      .where(and(eq(counterSessions.counterId, c.id), eq(counterSessions.status, 'ACTIVE'), gt(counterSessions.expiresAt, now)));
    if (live.length > 0 && !c.allowMultipleSessions) {
      if (env.DUPLICATE_LOGIN_POLICY === 'reject') {
        throw new AppError(409, 'SESSION_ALREADY_ACTIVE',
          'This counter already has an active session. Log out on the other device or ask the administrator to revoke it.');
      }
      await endSessions(tx, c.id, { reason: 'SUPERSEDED', now });
    }
    const [s] = await tx.insert(counterSessions).values({
      counterId: c.id, tokenJti: jti, deviceIdSnapshot: c.deviceId, operatorNameSnapshot: c.assignedOperator,
      loginIp: ip?.slice(0, 64) ?? null, loginAt: now, lastActivityAt: now, expiresAt, status: 'ACTIVE',
    }).returning();
    await refreshLiveStatus(tx, c.id, now);
    return { counter: c, session: s };
  });

  const token = jwt.sign({ role: 'counter', sid: session.id, exp: Math.floor(expiresAt.getTime() / 1000) }, env.JWT_SECRET, {
    algorithm: 'HS256', issuer: JWT_ISSUER, subject: counter.id, jwtid: jti,
  });
  return {
    token, tokenType: 'Bearer',
    counter: { id: counter.id, counterId: counter.counterId, deviceId: counter.deviceId,
      assignedOperator: counter.assignedOperator, assignedEventDays: counter.assignedEventDays },
    session: sessionInfo(session),
  };
}

export async function counterLogout(counter: Counter, session: CounterSession) {
  await db.transaction(async (tx) => {
    await lockCounter(tx, counter.id);
    await endSessions(tx, counter.id, { reason: 'USER_LOGOUT', sessionId: session.id });
    await refreshLiveStatus(tx, counter.id);
  });
  return { loggedOut: true };
}

/** Profile of the authenticated counter, read from the session (never from request input). */
export async function counterProfile(counter: Counter, session: CounterSession) {
  const [fresh] = await db.select().from(counters).where(eq(counters.id, counter.id));
  const event = await getEvent();
  const dto = toCounterDto(fresh ?? counter);
  const { loginId: _l, allowMultipleSessions: _a, ...safe } = dto;
  void _l; void _a;
  return { counter: safe, session: sessionInfo(session), event: { eventName: event.eventName, status: event.status,
    day1Date: event.day1Date, day2Date: event.day2Date, timezone: event.timezone } };
}

export { toEventDto };
