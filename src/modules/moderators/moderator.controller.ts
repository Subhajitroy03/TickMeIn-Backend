import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import * as svc from './moderator.service';

export const listModerators = asyncHandler(async (_req, res) =>
  sendSuccess(res, await svc.listModerators(), 'Moderators retrieved'));
export const createModerator = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.createModerator(req.body), 'Moderator created', 201));
export const updateModerator = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.updateModerator(req.params.id, req.body), 'Moderator updated'));
export const deleteModerator = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.deleteModerator(req.params.id), 'Moderator deleted'));
