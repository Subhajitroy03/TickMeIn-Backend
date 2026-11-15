import { z } from 'zod';

export const adminLoginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(256),
});

export const counterLoginSchema = z.object({
  loginId: z.string().trim().min(1).max(100),
  password: z.string().min(1).max(256),
});
