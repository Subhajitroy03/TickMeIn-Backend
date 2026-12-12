import { and, eq } from 'drizzle-orm';
import type { NextFunction, Request, Response } from 'express';
import jwt, { type JwtPayload } from 'jsonwebtoken';
import { db } from '../config/database';
import { env } from '../config/env';
import { adminUsers, counterSessions, counters, permissions, rolePermissions } from '../db/schema';
import { currentEventStatus, recordAttemptSafe, submittedScanIdFrom } from '../modules/audit/audit.service';
import { expireCounterSessions, lockCounter, refreshLiveStatus } from '../modules/sessions/session.service';
import { AppError } from '../utils/app-error';
import { asyncHandler } from '../utils/async-handler';
import { clock } from '../utils/clock';
import type { AttemptStatus } from '../db/schema';

export const JWT_ISSUER = 'checkmein-backend';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVITY_TOUCH_MS = 30_000;

/** Verifies the JWT signature (HS256 only). Expiry is judged against the app clock by the later guards. */
export function authenticateToken(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  try {
    const p = jwt.verify(header.slice(7).trim(), env.JWT_SECRET, {
      algorithms: ['HS256'], issuer: JWT_ISSUER, ignoreExpiration: true,
    }) as JwtPayload;
    if ((p.role !== 'admin' && p.role !== 'counter') || typeof p.sub !== 'string' || typeof p.exp !== 'number') {
      throw new Error('malformed claims');
    }
    req.auth = {
      role: p.role, sub: p.sub, sid: p.sid as string | undefined, jti: p.jti, exp: p.exp,
      expired: p.exp * 1000 <= clock.now().getTime(),
    };
    next();
  } catch {
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid or malformed token');
  }
}

/** Role-based authorization. Admin tokens can never reach counter routes and vice versa. */
export const authorize = (role: 'admin' | 'counter') => asyncHandler(async (req, _res, next) => {
  if (!req.auth) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
  if (req.auth.role !== role) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
  }
  if (role === 'admin') {
    if (req.auth.expired) throw new AppError(401, 'TOKEN_EXPIRED', 'Token has expired');
    if (req.auth.sub.toLowerCase() === env.ADMIN_EMAIL.toLowerCase()) {
      req.auth.isRootAdmin = true;
      req.auth.permissions = ['*'];
    } else {
      if (!UUID_RE.test(req.auth.sub)) {
        throw new AppError(401, 'INVALID_TOKEN', 'Invalid or malformed token');
      }
      const [user] = await db.select({ roleId: adminUsers.roleId })
        .from(adminUsers).where(eq(adminUsers.id, req.auth.sub)).limit(1);
      if (!user) {
        throw new AppError(401, 'INVALID_TOKEN', 'Invalid or malformed token');
      }
      const granted = await db.select({
        section: permissions.section,
        action: permissions.action,
      }).from(rolePermissions)
        .innerJoin(permissions, eq(permissions.id, rolePermissions.permissionId))
        .where(eq(rolePermissions.roleId, user.roleId));
      req.auth.roleId = user.roleId;
      req.auth.permissions = granted.map(({ section, action }) => `${section}:${action}`);
      req.auth.isRootAdmin = false;
    }
  }
  next();
});

export const requirePermission = (section: string, action: string) =>
  (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) throw new AppError(401, 'UNAUTHORIZED', 'Authentication required');
    if (req.auth.role !== 'admin') {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
    }
    if (!req.auth.permissions?.includes('*') && !req.auth.permissions?.includes(`${section}:${action}`)) {
      throw new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action');
    }
    next();
  };

/**
 * DB-backed counter session validation, run on EVERY protected counter request.
 * Counter identity comes only from the session row, never from request input.
 * With `auditCheckin`, identifiable failures are written to checkin_attempts.
 */
export const requireCounterSession = (opts: { auditCheckin?: boolean } = {}) =>
  asyncHandler(async (req, _res, next) => {
    const auth = req.auth!;
    const now = clock.now();

    const reject = async (
      status: AttemptStatus, http: number, message: string, rows?: { counter?: typeof counters.$inferSelect; sessionId?: string },
    ): Promise<never> => {
      if (opts.auditCheckin) {
        const ev = await currentEventStatus(rows?.counter?.eventId).catch(() => null);
        await recordAttemptSafe({
          status, submittedScanId: submittedScanIdFrom(req.body), eventId: ev?.id, eventStatus: ev?.status,
          counterId: rows?.counter?.id, sessionId: rows?.sessionId,
          operatorName: rows?.counter?.assignedOperator, deviceId: rows?.counter?.deviceId,
          counterIdentifier: rows?.counter?.counterId, rejectionReason: message, attemptedAt: now,
        });
      }
      throw new AppError(http, status, message);
    };

    if (!auth.sid || !UUID_RE.test(auth.sid) || !UUID_RE.test(auth.sub)) {
      return reject('UNAUTHORIZED', 401, 'Authentication required');
    }
    const [row] = await db
      .select({ session: counterSessions, counter: counters })
      .from(counterSessions)
      .innerJoin(counters, eq(counters.id, counterSessions.counterId))
      .where(and(eq(counterSessions.id, auth.sid), eq(counterSessions.counterId, auth.sub)))
      .limit(1);
    if (!row || row.session.tokenJti !== auth.jti) return reject('UNAUTHORIZED', 401, 'Authentication required');

    const { session, counter } = row;
    const ids = { counter, sessionId: session.id };
    if (!counter.isEnabled) return reject('COUNTER_DISABLED', 403, 'This counter has been disabled by the administrator', ids);
    if (session.eventId !== counter.eventId) return reject('COUNTER_INACTIVE', 401, 'Counter session is no longer active. Please log in again', ids);
    if (session.status !== 'ACTIVE' || session.expiresAt <= now) {
      if (session.status === 'ACTIVE') {
        await db.transaction(async (tx) => {
          await lockCounter(tx, counter.id);
          await expireCounterSessions(tx, counter.id, now);
          await refreshLiveStatus(tx, counter.id, now);
        });
      }
      return reject('COUNTER_INACTIVE', 401, 'Counter session is no longer active. Please log in again', ids);
    }
    if (now.getTime() - session.lastActivityAt.getTime() > ACTIVITY_TOUCH_MS) {
      await db.update(counterSessions).set({ lastActivityAt: now }).where(eq(counterSessions.id, session.id));
    }
    req.counterCtx = { counter, session };
    next();
  });

export const adminOnly = [authenticateToken, authorize('admin')];
export const counterOnly = [authenticateToken, authorize('counter'), requireCounterSession()];
