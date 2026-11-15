import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { ZodError } from 'zod';
import { env } from '../config/env';
import { AppError } from '../utils/app-error';
import { pgErrorCode } from '../utils/db-errors';
import { logger } from '../utils/logger';
import { sendError } from '../utils/response';

export const notFoundHandler = (req: Request, res: Response) =>
  sendError(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl.split('?')[0]} not found`);

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  const log = req.log ?? logger;
  if (err instanceof AppError) {
    if (err.status >= 500) log.error({ err }, err.message);
    return sendError(res, err.status, err.code, err.message, err.details);
  }
  if (err instanceof ZodError) {
    return sendError(res, 422, 'VALIDATION_ERROR', 'Validation failed',
      err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? `File too large (max ${env.MAX_UPLOAD_MB} MB)` : `Upload error: ${err.message}`;
    return sendError(res, 400, err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR', msg);
  }
  const e = err as { type?: string; status?: number };
  if (e?.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON');
  if (e?.type === 'entity.too.large') return sendError(res, 400, 'PAYLOAD_TOO_LARGE', 'Request body too large');
  if (pgErrorCode(err) === '23505') return sendError(res, 409, 'CONFLICT', 'A record with the same unique value already exists');
  if (pgErrorCode(err) === '23503') return sendError(res, 409, 'CONFLICT', 'Operation blocked by related records');
  if (pgErrorCode(err) === '55000') return sendError(res, 409, 'AUDIT_IMMUTABLE', 'Audit records cannot be modified or deleted');

  log.error({ err }, 'Unhandled error');
  return sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected error occurred');
}
