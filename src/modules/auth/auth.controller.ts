import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import { env } from '../../config/env';
import * as svc from './auth.service';

export const adminLogin = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.adminLogin(req.body.email, req.body.password), 'Login successful'));

export const adminMe = asyncHandler(async (_req, res) =>
  sendSuccess(res, { email: env.ADMIN_EMAIL.toLowerCase(), role: 'admin' }, 'Administrator profile'));

export const counterLogin = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.counterLogin(req.body.loginId, req.body.password, req.ip), 'Login successful'));

export const counterLogout = asyncHandler(async (req, res) => {
  const { counter, session } = req.counterCtx!;
  sendSuccess(res, await svc.counterLogout(counter, session), 'Logged out');
});

export const counterMe = asyncHandler(async (req, res) => {
  const { counter, session } = req.counterCtx!;
  sendSuccess(res, await svc.counterProfile(counter, session), 'Counter profile');
});
