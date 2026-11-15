import { z } from 'zod';

const email = z.string().trim().email().max(255);
const password = z.string().min(8, 'Password must be at least 8 characters').max(128);

export const idParam = z.object({ id: z.string().uuid() });
export const createModeratorSchema = z.object({ email, password });
export const updateModeratorSchema = z.object({
  email: email.optional(),
  password: password.optional(),
}).refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');
