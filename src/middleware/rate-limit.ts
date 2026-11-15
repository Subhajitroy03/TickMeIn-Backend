import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { lt, sql } from 'drizzle-orm';
import { db } from '../config/database';
import { rateLimits } from '../db/schema';
import { AppError } from '../utils/app-error';
import { logger } from '../utils/logger';

export interface HitResult { allowed: boolean; hits: number; limit: number; resetInSec: number }

/**
 * Fixed-window counter in PostgreSQL (shared across all serverless instances).
 * Uses real wall-clock time on purpose (not the test-overridable app clock).
 * Fails OPEN on database errors so an outage of this table can never block check-ins at the gate.
 */
export async function hit(key: string, windowSec: number, max: number): Promise<HitResult> {
  const nowSec = Math.floor(Date.now() / 1000);
  const windowStart = Math.floor(nowSec / windowSec) * windowSec;
  try {
    const [row] = await db
      .insert(rateLimits)
      .values({ key, windowStart, hits: 1 })
      .onConflictDoUpdate({ target: [rateLimits.key, rateLimits.windowStart], set: { hits: sql`${rateLimits.hits} + 1` } })
      .returning({ hits: rateLimits.hits });
    if (Math.random() < 0.01) {
      db.delete(rateLimits).where(lt(rateLimits.windowStart, nowSec - 86400)).catch((err) => logger.warn({ err }, 'rate limit cleanup failed'));
    }
    return { allowed: row.hits <= max, hits: row.hits, limit: max, resetInSec: windowStart + windowSec - nowSec };
  } catch (err) {
    logger.error({ err }, 'rate limiter unavailable; failing open');
    return { allowed: true, hits: 0, limit: max, resetInSec: windowSec };
  }
}

export const clientIp = (req: Request) => req.ip ?? req.socket.remoteAddress ?? 'unknown';

export function rateLimit(opts: { name: string; windowSec: number; max: number; key?: (req: Request) => string }): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = `${opts.name}:${opts.key ? opts.key(req) : clientIp(req)}`;
      const r = await hit(key, opts.windowSec, opts.max);
      res.setHeader('X-RateLimit-Limit', String(opts.max));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, opts.max - r.hits)));
      if (!r.allowed) {
        res.setHeader('Retry-After', String(r.resetInSec));
        throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Please try again later.');
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}
