import { z } from 'zod';

const email = z.string().trim().email().max(255);
const password = z.string().min(8, 'Password must be at least 8 characters').max(128);
const id = z.string().uuid();

export const roleIdParam = z.object({ id });
export const createRoleSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(2000).optional(),
  permissionIds: z.array(id).default([]),
});
export const updateRoleSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  permissionIds: z.array(id).optional(),
}).refine((value) => Object.keys(value).length > 0, 'Provide at least one field to update');

export const userIdParam = z.object({ id });
export const createAdminUserSchema = z.object({
  email,
  password,
  roleId: id,
});
export const updateAdminUserSchema = z.object({
  email: email.optional(),
  password: password.optional(),
  roleId: id.optional(),
}).refine((value) => Object.keys(value).length > 0, 'Provide at least one field to update');
