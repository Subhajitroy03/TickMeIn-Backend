import { desc, eq } from 'drizzle-orm';
import { db } from '../../config/database';
import { moderators, type Moderator } from '../../db/schema';
import { conflict, notFound } from '../../utils/app-error';
import { isUniqueViolation } from '../../utils/db-errors';
import { hashPassword } from '../../utils/passwords';

const toModeratorDto = (moderator: Moderator) => ({
  id: moderator.id,
  email: moderator.email,
  role: moderator.role,
  createdAt: moderator.createdAt,
  updatedAt: moderator.updatedAt,
});

function translateUnique(err: unknown): never {
  if (isUniqueViolation(err)) throw conflict('Email is already in use', 'DUPLICATE_MODERATOR_EMAIL');
  throw err;
}

export async function listModerators() {
  const rows = await db.select().from(moderators).orderBy(desc(moderators.createdAt));
  return rows.map(toModeratorDto);
}

export async function createModerator(input: { email: string; password: string }) {
  try {
    const [row] = await db.insert(moderators).values({
      email: input.email.toLowerCase(),
      passwordHash: await hashPassword(input.password),
      role: 'moderator',
    }).returning();
    return toModeratorDto(row);
  } catch (err) {
    return translateUnique(err);
  }
}

async function getModeratorOr404(id: string) {
  const [row] = await db.select().from(moderators).where(eq(moderators.id, id)).limit(1);
  if (!row) throw notFound('Moderator');
  return row;
}

export async function updateModerator(id: string, input: { email?: string; password?: string }) {
  await getModeratorOr404(id);
  try {
    const [row] = await db.update(moderators).set({
      ...(input.email ? { email: input.email.toLowerCase() } : {}),
      ...(input.password ? { passwordHash: await hashPassword(input.password) } : {}),
    }).where(eq(moderators.id, id)).returning();
    return toModeratorDto(row);
  } catch (err) {
    return translateUnique(err);
  }
}

export async function deleteModerator(id: string) {
  await getModeratorOr404(id);
  await db.delete(moderators).where(eq(moderators.id, id));
  return { deleted: true };
}
