import { and, count, desc, eq } from 'drizzle-orm';
import { db } from '../../config/database';
import type { DbOrTx } from '../../config/database';
import { eventAuditLogs, events } from '../../db/schema';
import { notFound } from '../../utils/app-error';
import { offsetOf, pageResult } from '../../utils/pagination';

export interface AdminActor {
  id: string | null;
  identifier: string;
}

export async function recordEventAudit(
  tx: DbOrTx,
  eventId: string,
  actor: AdminActor,
  action: string,
  entityType: string,
  entityId?: string | null,
  before?: unknown,
  after?: unknown,
) {
  await tx.insert(eventAuditLogs).values({
    eventId,
    actorId: actor.id,
    actorIdentifier: actor.identifier,
    action,
    entityType,
    entityId: entityId ?? null,
    before: before ?? null,
    after: after ?? null,
  });
}

export async function listEventAuditHistory(
  eventId: string,
  query: {
    page: number;
    pageSize: number;
    action?: string;
    entityType?: string;
    entityId?: string;
  },
) {
  const [event] = await db.select({ id: events.id }).from(events).where(eq(events.id, eventId));
  if (!event) throw notFound('Event');

  const conditions = [eq(eventAuditLogs.eventId, eventId)];
  if (query.action) conditions.push(eq(eventAuditLogs.action, query.action));
  if (query.entityType) conditions.push(eq(eventAuditLogs.entityType, query.entityType));
  if (query.entityId) conditions.push(eq(eventAuditLogs.entityId, query.entityId));
  const where = and(...conditions);
  const [rows, [{ total }]] = await Promise.all([
    db.select().from(eventAuditLogs).where(where)
      .orderBy(desc(eventAuditLogs.createdAt), desc(eventAuditLogs.id))
      .limit(query.pageSize).offset(offsetOf(query.page, query.pageSize)),
    db.select({ total: count() }).from(eventAuditLogs).where(where),
  ]);
  return pageResult(rows, total, query.page, query.pageSize);
}
