import type { NextFunction, Request, Response } from 'express';
import type { ZodTypeAny } from 'zod';
import { AppError } from '../utils/app-error';

interface Schemas { body?: ZodTypeAny; query?: ZodTypeAny; params?: ZodTypeAny }

/** Validates and replaces req.params / req.query / req.body with the parsed (coerced, trimmed) values. */
export const validate = (schemas: Schemas) => (req: Request, _res: Response, next: NextFunction) => {
  const issues: { location: string; path: string; message: string }[] = [];
  for (const key of ['params', 'query', 'body'] as const) {
    const schema = schemas[key];
    if (!schema) continue;
    const result = schema.safeParse(req[key] ?? {});
    if (result.success) (req as unknown as Record<string, unknown>)[key] = result.data;
    else issues.push(...result.error.issues.map((i) => ({ location: key, path: i.path.join('.'), message: i.message })));
  }
  if (issues.length) throw new AppError(422, 'VALIDATION_ERROR', 'Validation failed', issues);
  next();
};
