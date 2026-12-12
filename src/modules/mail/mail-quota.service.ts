import { and, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import { db } from '../../config/database';
import { env } from '../../config/env';
import {
  emailDailyQuotas, emailQuotaReservations, emailRateLimitEvents,
  type EmailQuotaReservationKind,
} from '../../db/schema';
import { clock } from '../../utils/clock';
import { localDateString, zonedDayBoundary } from '../../utils/time';

export function currentQuotaDate(tz = env.MAIL_TIMEZONE, now = clock.now()): string {
  return localDateString(now, tz);
}

export function nextQuotaResetAt(tz = env.MAIL_TIMEZONE, now = clock.now()): Date {
  const today = currentQuotaDate(tz, now);
  const [y, m, d] = today.split('-').map(Number);
  const nextUtc = new Date(Date.UTC(y, m - 1, d + 1));
  const tomorrow = nextUtc.toISOString().slice(0, 10);
  return zonedDayBoundary(tomorrow, tz, false);
}

export interface DailyQuotaStatus {
  senderScope: string;
  quotaDate: string;
  timezone: string;
  dailyLimit: number;
  acceptedToday: number;
  campaignAcceptedToday: number;
  testAcceptedToday: number;
  reservedToday: number;
  unknownToday: number;
  usedToday: number;
  remainingToday: number;
  nextResetAt: Date;
}

export async function getDailyQuotaStatus(
  senderScope: string,
  dailyLimit = env.MAIL_DAILY_LIMIT,
  tz = env.MAIL_TIMEZONE,
  now = clock.now(),
): Promise<DailyQuotaStatus> {
  const quotaDate = currentQuotaDate(tz, now);
  const [row] = await db.select().from(emailDailyQuotas)
    .where(and(eq(emailDailyQuotas.senderScope, senderScope), eq(emailDailyQuotas.quotaDate, quotaDate)))
    .limit(1);

  let campaignAcceptedToday = 0;
  let testAcceptedToday = 0;
  if (row) {
    const byKind = await db.select({
      kind: emailQuotaReservations.kind,
      cnt: sql<number>`count(*)::int`,
    }).from(emailQuotaReservations).where(and(
      eq(emailQuotaReservations.quotaId, row.id),
      eq(emailQuotaReservations.status, 'ACCEPTED'),
    )).groupBy(emailQuotaReservations.kind);
    for (const item of byKind) {
      if (item.kind === 'TEST') testAcceptedToday = item.cnt;
      if (item.kind === 'CAMPAIGN') campaignAcceptedToday = item.cnt;
    }
  }

  const acceptedToday = row?.acceptedCount ?? 0;
  const reservedToday = row?.reservedCount ?? 0;
  const unknownToday = row?.unknownCount ?? 0;
  const usedToday = acceptedToday + reservedToday + unknownToday;
  const remainingToday = Math.max(0, dailyLimit - usedToday);

  return {
    senderScope,
    quotaDate,
    timezone: tz,
    dailyLimit,
    acceptedToday,
    campaignAcceptedToday: campaignAcceptedToday || Math.max(0, acceptedToday - testAcceptedToday),
    testAcceptedToday,
    reservedToday,
    unknownToday,
    usedToday,
    remainingToday,
    nextResetAt: nextQuotaResetAt(tz, now),
  };
}

export interface ReserveQuotaInput {
  senderScope: string;
  dailyLimit?: number;
  tz?: string;
  now?: Date;
  kind: EmailQuotaReservationKind;
  campaignId?: string;
  recipientId?: string;
  leaseSeconds?: number;
}

export type DailyQuotaReservation =
  | {
    reserved: true;
    quotaId: string;
    reservationId: string;
    quotaDate: string;
    acceptedToday: number;
    usedToday: number;
    remainingAfter: number;
  }
  | {
    reserved: false;
    duplicateBlocked: boolean;
    quotaDate: string;
    acceptedToday: number;
    usedToday: number;
    remainingAfter: 0;
    nextResetAt: Date;
  };

/**
 * Atomically reserves one daily quota slot linked to a recipient (or TEST send)
 * in the `tz` calendar day. Reconciles any expired RESERVED reservations before
 * evaluating capacity so crashed invocations never leak quota.
 */
export async function reserveDailyQuotaSlot(input: ReserveQuotaInput): Promise<DailyQuotaReservation> {
  const dailyLimit = input.dailyLimit ?? env.MAIL_DAILY_LIMIT;
  const tz = input.tz ?? env.MAIL_TIMEZONE;
  const now = input.now ?? clock.now();
  const leaseSeconds = input.leaseSeconds ?? env.MAIL_LEASE_SECONDS;
  const quotaDate = currentQuotaDate(tz, now);
  const expiresAt = new Date(now.getTime() + leaseSeconds * 1000);

  return db.transaction(async (tx) => {
    await tx.insert(emailDailyQuotas).values({
      senderScope: input.senderScope,
      quotaDate,
      timezone: tz,
      acceptedCount: 0,
      reservedCount: 0,
      unknownCount: 0,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoNothing({
      target: [emailDailyQuotas.senderScope, emailDailyQuotas.quotaDate],
    });

    const [row] = await tx.select().from(emailDailyQuotas)
      .where(and(eq(emailDailyQuotas.senderScope, input.senderScope), eq(emailDailyQuotas.quotaDate, quotaDate)))
      .for('update');

    // Reconcile any expired RESERVED slots on this quota day (e.g. crashed Vercel invocation).
    const expiredReleased = await tx.update(emailQuotaReservations).set({
      status: 'RELEASED',
      updatedAt: now,
    }).where(and(
      eq(emailQuotaReservations.quotaId, row.id),
      eq(emailQuotaReservations.status, 'RESERVED'),
      lte(emailQuotaReservations.expiresAt, now),
    )).returning({ id: emailQuotaReservations.id });

    let currentReserved = row.reservedCount;
    if (expiredReleased.length > 0) {
      currentReserved = Math.max(0, currentReserved - expiredReleased.length);
      await tx.update(emailDailyQuotas).set({
        reservedCount: currentReserved,
        updatedAt: now,
      }).where(eq(emailDailyQuotas.id, row.id));
    }

    if (input.recipientId) {
      const [existingActive] = await tx.select({ id: emailQuotaReservations.id })
        .from(emailQuotaReservations)
        .where(and(
          eq(emailQuotaReservations.recipientId, input.recipientId),
          inArray(emailQuotaReservations.status, ['RESERVED', 'ACCEPTED', 'UNKNOWN']),
        ))
        .limit(1);
      if (existingActive) {
        const used = row.acceptedCount + currentReserved + row.unknownCount;
        return {
          reserved: false,
          duplicateBlocked: true,
          quotaDate,
          acceptedToday: row.acceptedCount,
          usedToday: used,
          remainingAfter: 0,
          nextResetAt: nextQuotaResetAt(tz, now),
        };
      }
    }

    const used = row.acceptedCount + currentReserved + row.unknownCount;
    if (used >= dailyLimit) {
      return {
        reserved: false,
        duplicateBlocked: false,
        quotaDate,
        acceptedToday: row.acceptedCount,
        usedToday: used,
        remainingAfter: 0,
        nextResetAt: nextQuotaResetAt(tz, now),
      };
    }

    const [reservation] = await tx.insert(emailQuotaReservations).values({
      quotaId: row.id,
      senderScope: input.senderScope,
      quotaDate,
      kind: input.kind,
      campaignId: input.campaignId ?? null,
      recipientId: input.recipientId ?? null,
      status: 'RESERVED',
      expiresAt,
      createdAt: now,
      updatedAt: now,
    }).returning({ id: emailQuotaReservations.id });

    const nextReserved = currentReserved + 1;
    await tx.update(emailDailyQuotas).set({
      reservedCount: nextReserved,
      updatedAt: now,
    }).where(eq(emailDailyQuotas.id, row.id));

    const usedAfter = row.acceptedCount + nextReserved + row.unknownCount;
    return {
      reserved: true,
      quotaId: row.id,
      reservationId: reservation.id,
      quotaDate,
      acceptedToday: row.acceptedCount,
      usedToday: usedAfter,
      remainingAfter: Math.max(0, dailyLimit - usedAfter),
    };
  });
}

/**
 * Reconciles a quota reservation idempotently when SMTP finishes or fails.
 */
export async function finalizeDailyQuotaSlot(
  reservationId: string,
  outcome: 'SENT' | 'RELEASE' | 'UNKNOWN',
  now = clock.now(),
): Promise<void> {
  await db.transaction(async (tx) => {
    const [res] = await tx.select().from(emailQuotaReservations)
      .where(eq(emailQuotaReservations.id, reservationId))
      .for('update');
    if (!res || res.status !== 'RESERVED') return;

    await tx.select({ id: emailDailyQuotas.id }).from(emailDailyQuotas)
      .where(eq(emailDailyQuotas.id, res.quotaId))
      .for('update');

    const nextStatus = outcome === 'SENT' ? 'ACCEPTED' : outcome === 'UNKNOWN' ? 'UNKNOWN' : 'RELEASED';
    await tx.update(emailQuotaReservations).set({
      status: nextStatus,
      updatedAt: now,
    }).where(eq(emailQuotaReservations.id, reservationId));

    if (outcome === 'SENT') {
      await tx.update(emailDailyQuotas).set({
        reservedCount: sql`GREATEST(0, ${emailDailyQuotas.reservedCount} - 1)`,
        acceptedCount: sql`${emailDailyQuotas.acceptedCount} + 1`,
        updatedAt: now,
      }).where(eq(emailDailyQuotas.id, res.quotaId));
    } else if (outcome === 'UNKNOWN') {
      await tx.update(emailDailyQuotas).set({
        reservedCount: sql`GREATEST(0, ${emailDailyQuotas.reservedCount} - 1)`,
        unknownCount: sql`${emailDailyQuotas.unknownCount} + 1`,
        updatedAt: now,
      }).where(eq(emailDailyQuotas.id, res.quotaId));
    } else {
      await tx.update(emailDailyQuotas).set({
        reservedCount: sql`GREATEST(0, ${emailDailyQuotas.reservedCount} - 1)`,
        updatedAt: now,
      }).where(eq(emailDailyQuotas.id, res.quotaId));
    }
  });
}

/**
 * Releases any lingering RESERVED quota slots belonging to recovered crashed recipient leases.
 */
export async function releaseStaleRecipientReservations(
  recipientIds: string[],
  now = clock.now(),
): Promise<number> {
  if (!recipientIds.length) return 0;
  return db.transaction(async (tx) => {
    const stale = await tx.select().from(emailQuotaReservations)
      .where(and(
        inArray(emailQuotaReservations.recipientId, recipientIds),
        eq(emailQuotaReservations.status, 'RESERVED'),
      ))
      .for('update');
    if (!stale.length) return 0;

    await tx.update(emailQuotaReservations).set({
      status: 'RELEASED',
      updatedAt: now,
    }).where(inArray(emailQuotaReservations.id, stale.map((s) => s.id)));

    const decrementsByQuota = new Map<string, number>();
    for (const s of stale) {
      decrementsByQuota.set(s.quotaId, (decrementsByQuota.get(s.quotaId) ?? 0) + 1);
    }
    for (const [quotaId, countToRelease] of decrementsByQuota) {
      await tx.update(emailDailyQuotas).set({
        reservedCount: sql`GREATEST(0, ${emailDailyQuotas.reservedCount} - ${countToRelease})`,
        updatedAt: now,
      }).where(eq(emailDailyQuotas.id, quotaId));
    }
    return stale.length;
  });
}

export interface RateLimitReservation {
  allowed: boolean;
  retryAfterMs: number;
  countInWindow: number;
}

/**
 * Global rolling 60-second rate limiter enforced in PostgreSQL across all campaigns,
 * test emails, and Vercel serverless instances sharing `senderScope`.
 */
export async function reserveGlobalRateLimitSlot(
  senderScope: string,
  rateLimitPerMinute = env.MAIL_RATE_LIMIT_PER_MINUTE,
  now = clock.now(),
): Promise<RateLimitReservation> {
  const windowStart = new Date(now.getTime() - 60_000);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('tickmein_mail_rate:' || ${senderScope}))`);

    await tx.delete(emailRateLimitEvents).where(
      and(eq(emailRateLimitEvents.senderScope, senderScope), sql`${emailRateLimitEvents.attemptedAt} <= ${windowStart}`),
    );

    const [stats] = await tx.select({
      cnt: sql<number>`count(*)::int`,
      oldest: sql<Date | null>`min(${emailRateLimitEvents.attemptedAt})`,
    }).from(emailRateLimitEvents).where(
      and(eq(emailRateLimitEvents.senderScope, senderScope), gt(emailRateLimitEvents.attemptedAt, windowStart)),
    );

    const countInWindow = stats?.cnt ?? 0;
    if (countInWindow >= rateLimitPerMinute) {
      const oldestMs = stats?.oldest ? new Date(stats.oldest).getTime() : now.getTime();
      const retryAfterMs = Math.max(100, (oldestMs + 60_000) - now.getTime());
      return { allowed: false, retryAfterMs, countInWindow };
    }

    await tx.insert(emailRateLimitEvents).values({
      senderScope,
      attemptedAt: now,
    });

    return { allowed: true, retryAfterMs: 0, countInWindow: countInWindow + 1 };
  });
}
