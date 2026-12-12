import { randomInt } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db, type Tx } from '../../config/database';
import { eventIdSequences, eventOrderIds, events } from '../../db/schema';
import { conflict, notFound } from '../../utils/app-error';
import type { AdminActor } from './event-audit.service';
import { recordEventAudit } from './event-audit.service';
import { orderIdConfigSchema } from './attendee-config.schemas';

type OrderIdConfig = ReturnType<typeof orderIdConfigSchema.parse>;

function normalizeConfig(raw: unknown): OrderIdConfig {
  const parsed = orderIdConfigSchema.parse(raw);
  if (parsed.preset === 'numeric') {
    return { ...parsed, method: 'random', uppercase: false, lowercase: false, numbers: true, specialCharacters: false };
  }
  if (parsed.preset === 'alphanumeric' || parsed.preset === 'random_alphanumeric') {
    return { ...parsed, method: 'random', uppercase: true, lowercase: false, numbers: true, specialCharacters: false };
  }
  if (parsed.preset === 'prefix_sequential') {
    return { ...parsed, method: 'sequential', uppercase: false, lowercase: false, numbers: true, specialCharacters: false };
  }
  return parsed;
}

function characterPool(config: OrderIdConfig): string {
  const parts: string[] = [];
  if (config.uppercase) parts.push('ABCDEFGHJKLMNPQRSTUVWXYZ');
  if (config.lowercase) parts.push('abcdefghijkmnopqrstuvwxyz');
  if (config.numbers) parts.push('23456789');
  if (config.specialCharacters) parts.push(config.specialCharacterSet);
  return [...new Set(parts.join(''))].join('');
}

function formatRandom(config: OrderIdConfig, pool: string): string {
  const width = config.length - config.prefix.length - config.separator.length;
  let suffix = '';
  for (let i = 0; i < width; i++) suffix += pool[randomInt(pool.length)];
  return `${config.prefix}${config.separator}${suffix}`;
}

function formatSequential(config: OrderIdConfig, value: number): string | null {
  const width = config.length - config.prefix.length - config.separator.length;
  const digits = String(value);
  if (digits.length > width) return null;
  return `${config.prefix}${config.separator}${digits.padStart(width, '0')}`;
}

async function lockEvent(tx: Tx, eventId: string) {
  const [event] = await tx.select().from(events).where(eq(events.id, eventId)).for('update');
  if (!event) throw notFound('Event');
  return event;
}

type OrderIdState = 'RESERVED' | 'ASSIGNED';

async function generateIdsInTransaction(tx: Tx, eventId: string, count: number, state: OrderIdState) {
  if (count === 0) return [];
  const event = await lockEvent(tx, eventId);
  const config = normalizeConfig(event.orderIdConfig);
  const generated: string[] = [];
  if (config.method === 'sequential') {
    await tx.insert(eventIdSequences).values({ eventId }).onConflictDoNothing();
    const [sequence] = await tx.select().from(eventIdSequences)
      .where(eq(eventIdSequences.eventId, eventId)).for('update');
    let nextValue = sequence.nextValue;
    let attempts = 0;
    while (generated.length < count && attempts < count * 20) {
      attempts++;
      const orderId = formatSequential(config, nextValue);
      nextValue++;
      if (!orderId) throw conflict('The sequential Order ID space is exhausted', 'ORDER_ID_SPACE_EXHAUSTED');
      const inserted = await tx.insert(eventOrderIds).values({ eventId, orderId, state })
        .onConflictDoNothing().returning({ orderId: eventOrderIds.orderId });
      if (inserted.length) generated.push(orderId);
    }
    if (generated.length !== count) throw conflict('Could not generate the requested Order IDs', 'ORDER_ID_COLLISION');
    await tx.update(eventIdSequences).set({ nextValue }).where(eq(eventIdSequences.eventId, eventId));
  } else {
    const pool = characterPool(config);
    const width = config.length - config.prefix.length - config.separator.length;
    if (!pool || width < 1 || width * Math.log10(pool.length) < 3) {
      throw conflict('The configured format has insufficient ID space', 'ORDER_ID_SPACE_TOO_SMALL');
    }
    let attempts = 0;
    while (generated.length < count && attempts < count * 40) {
      attempts++;
      const orderId = formatRandom(config, pool);
      const inserted = await tx.insert(eventOrderIds).values({ eventId, orderId, state })
        .onConflictDoNothing().returning({ orderId: eventOrderIds.orderId });
      if (inserted.length) generated.push(orderId);
    }
    if (generated.length !== count) throw conflict('Could not generate the requested Order IDs', 'ORDER_ID_COLLISION');
  }
  return generated;
}

export async function generateAndAssignOrderIds(tx: Tx, eventId: string, count: number) {
  return generateIdsInTransaction(tx, eventId, count, 'ASSIGNED');
}

export async function generateOrderIds(eventId: string, count: number, actor: AdminActor) {
  return db.transaction(async (tx) => {
    const reserved = await generateIdsInTransaction(tx, eventId, count, 'RESERVED');
    await recordEventAudit(tx, eventId, actor, 'order_ids.generated', 'order_id_batch', null,
      null, { count: reserved.length, state: 'RESERVED' });
    return { eventId, orderIds: reserved, state: 'RESERVED' as const };
  });
}

export async function claimOrderId(tx: Tx, eventId: string, orderId: string) {
  const [created] = await tx.insert(eventOrderIds).values({ eventId, orderId, state: 'ASSIGNED' })
    .onConflictDoNothing().returning({ orderId: eventOrderIds.orderId });
  if (created) return;
  const [registry] = await tx.select().from(eventOrderIds)
    .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, orderId))).for('update');
  if (!registry) throw conflict('Order ID could not be claimed', 'ORDER_ID_CLAIM_FAILED');
  if (registry.state === 'ASSIGNED') {
    throw conflict(`Order ID "${orderId}" is already assigned`, 'DUPLICATE_ORDER_ID');
  }
  if (registry.state === 'VOID') {
    throw conflict(`Order ID "${orderId}" has been voided`, 'VOID_ORDER_ID');
  }
  await tx.update(eventOrderIds).set({ state: 'ASSIGNED' })
    .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, orderId)));
}

export async function voidReservedOrderId(eventId: string, orderId: string, actor: AdminActor) {
  return db.transaction(async (tx) => {
    await lockEvent(tx, eventId);
    const [current] = await tx.select().from(eventOrderIds)
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, orderId))).for('update');
    if (!current) throw notFound('Reserved Order ID');
    if (current.state !== 'RESERVED') {
      throw conflict('Only reserved Order IDs can be voided', 'ORDER_ID_NOT_RESERVED');
    }
    const [updated] = await tx.update(eventOrderIds).set({ state: 'VOID' })
      .where(and(eq(eventOrderIds.eventId, eventId), eq(eventOrderIds.orderId, orderId))).returning();
    await recordEventAudit(tx, eventId, actor, 'order_id.voided', 'order_id', orderId,
      { state: current.state }, { state: updated.state });
    return updated;
  });
}
