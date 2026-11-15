import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import * as svc from './counter.service';

export const createCounter = asyncHandler(async (req, res) => sendSuccess(res, await svc.createCounter(req.body), 'Counter created', 201));
export const listCounters = asyncHandler(async (req, res) => sendSuccess(res, await svc.listCounters(req.query as never), 'Counters retrieved'));
export const getCounter = asyncHandler(async (req, res) => sendSuccess(res, await svc.getCounterDetails(req.params.id), 'Counter retrieved'));
export const updateCounter = asyncHandler(async (req, res) => sendSuccess(res, await svc.updateCounter(req.params.id, req.body), 'Counter updated'));
export const setStatus = asyncHandler(async (req, res) => {
  const out = await svc.setCounterEnabled(req.params.id, req.body.isEnabled);
  sendSuccess(res, out, out.isEnabled ? 'Counter enabled' : 'Counter disabled and active sessions revoked');
});
export const resetPassword = asyncHandler(async (req, res) => sendSuccess(res, await svc.resetCounterPassword(req.params.id, req.body.password), 'Counter password reset; active sessions revoked'));
export const activity = asyncHandler(async (req, res) => sendSuccess(res, await svc.counterActivity(req.params.id, req.query as never), 'Counter activity retrieved'));
