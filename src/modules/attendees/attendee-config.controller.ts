import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import type { AdminActor } from './event-audit.service';
import * as svc from './attendee-config.service';
import { generateOrderIds, voidReservedOrderId } from './order-id.service';
import { listFieldsQuery } from './attendee-config.schemas';

function actorFromRequest(req: Express.Request): AdminActor {
  const auth = req.auth!;
  return {
    id: auth.isRootAdmin ? null : auth.sub,
    identifier: auth.isRootAdmin ? auth.sub.toLowerCase() : auth.sub,
  };
}

export const getConfig = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.getAttendeeConfig(req.params.eventId), 'Attendee configuration retrieved'));
export const updateConfig = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.updateAttendeeConfig(req.params.eventId, req.body, actorFromRequest(req)), 'Attendee configuration updated'));
export const listFields = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.listAttendeeFields(req.params.eventId, listFieldsQuery.parse(req.query).includeArchived), 'Attendee fields retrieved'));
export const createField = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.createAttendeeField(req.params.eventId, req.body, actorFromRequest(req)), 'Attendee field created', 201));
export const updateField = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.updateAttendeeField(req.params.eventId, req.params.fieldId, req.body, actorFromRequest(req)), 'Attendee field updated'));
export const reorderFields = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.reorderAttendeeFields(req.params.eventId, req.body.fieldKeys, actorFromRequest(req)), 'Attendee fields reordered'));
export const archiveField = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.archiveAttendeeField(req.params.eventId, req.params.fieldId, actorFromRequest(req)), 'Attendee field archived'));
export const restoreField = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.restoreAttendeeField(req.params.eventId, req.params.fieldId, actorFromRequest(req)), 'Attendee field restored'));
export const generateIds = asyncHandler(async (req, res) =>
  sendSuccess(res, await generateOrderIds(req.params.eventId, req.body.count, actorFromRequest(req)), 'Order IDs reserved', 201));
export const voidOrderId = asyncHandler(async (req, res) =>
  sendSuccess(res, await voidReservedOrderId(req.params.eventId, req.params.orderId, actorFromRequest(req)), 'Order ID voided'));
