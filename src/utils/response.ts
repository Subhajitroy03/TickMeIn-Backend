import type { Response } from 'express';

export function sendSuccess(res: Response, data: unknown = {}, message = 'Operation completed successfully', status = 200) {
  return res.status(status).json({ success: true, message, data });
}

export function sendError(res: Response, status: number, code: string, message: string, details?: unknown) {
  return res.status(status).json({
    success: false,
    message,
    error: { code, ...(details !== undefined ? { details } : {}) },
  });
}
