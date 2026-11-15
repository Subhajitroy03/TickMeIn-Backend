import { z } from 'zod';

export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export const sortOrderSchema = z.enum(['asc', 'desc']).default('desc');

export const offsetOf = (page: number, pageSize: number) => (page - 1) * pageSize;

export function pageResult<T>(items: T[], total: number, page: number, pageSize: number) {
  return { items, pagination: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) } };
}
