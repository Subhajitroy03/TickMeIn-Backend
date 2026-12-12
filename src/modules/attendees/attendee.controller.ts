import { badRequest, unprocessable } from '../../utils/app-error';
import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import * as svc from './attendee.service';
import {
  assertSupportedImportFile, confirmImport, listImportHistory, previewEventImport, previewImport,
} from './import.service';
import type { AdminActor } from './event-audit.service';
import { getEvent } from '../events/event.service';

export const list = asyncHandler(async (req, res) => sendSuccess(res, await svc.listAttendees(req.query as never), 'Attendees retrieved'));
export const get = asyncHandler(async (req, res) => sendSuccess(res, await svc.getAttendeeDetails(req.params.id), 'Attendee retrieved'));
const actorFromRequest = (req: Express.Request): AdminActor => ({
  id: req.auth!.isRootAdmin ? null : req.auth!.sub,
  identifier: req.auth!.isRootAdmin ? req.auth!.sub.toLowerCase() : req.auth!.sub,
});
export const create = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.createEventAttendee((await getEvent()).id, req.body, actorFromRequest(req), true), 'Attendee created', 201));
export const update = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.updateEventAttendee((await getEvent()).id, req.params.id, req.body, actorFromRequest(req), true), 'Attendee updated'));
export const remove = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.deleteAttendee(req.params.id, actorFromRequest(req)), 'Attendee archived'));
export const activity = asyncHandler(async (req, res) => sendSuccess(res, await svc.attendeeActivity(req.params.id, req.query as never), 'Attendee activity retrieved'));

export const eventList = asyncHandler(async (req, res) => sendSuccess(res,
  await svc.listAttendees(req.query as never, req.params.eventId), 'Attendees retrieved'));
export const eventGet = asyncHandler(async (req, res) => sendSuccess(res,
  await svc.getAttendeeDetails(req.params.id, req.params.eventId), 'Attendee retrieved'));
export const eventCreate = asyncHandler(async (req, res) => sendSuccess(res,
  await svc.createEventAttendee(req.params.eventId, req.body, actorFromRequest(req)), 'Attendee created', 201));
export const eventUpdate = asyncHandler(async (req, res) => sendSuccess(res,
  await svc.updateEventAttendee(req.params.eventId, req.params.id, req.body, actorFromRequest(req)), 'Attendee updated'));
export const eventRemove = asyncHandler(async (req, res) => sendSuccess(res,
  await svc.archiveEventAttendee(req.params.eventId, req.params.id, actorFromRequest(req)), 'Attendee archived'));
export const eventRestore = asyncHandler(async (req, res) => sendSuccess(res,
  await svc.restoreEventAttendee(req.params.eventId, req.params.id, actorFromRequest(req)), 'Attendee restored'));
export const eventActivity = asyncHandler(async (req, res) => sendSuccess(res,
  await svc.attendeeActivity(req.params.id, req.query as never, req.params.eventId), 'Attendee activity retrieved'));

export const importPreview = asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('Attach an .xlsx or .csv file in the "file" form field', 'FILE_REQUIRED');
  assertSupportedImportFile(req.file.buffer, req.file.originalname);
  const event = await getEvent();
  const actor = actorFromRequest(req);
  const preview = /\.csv$/i.test(req.file.originalname)
    ? await previewEventImport(req.file, event.id, actor)
    : await previewImport(req.file, event.id, actor);
  sendSuccess(res, preview, 'Import preview generated. Nothing has been imported yet.');
});

export const importConfirm = asyncHandler(async (req, res) =>
  sendSuccess(res, await confirmImport(req.body.importId, (await getEvent()).id, actorFromRequest(req)), 'Import completed'));

function manualMappingFromRequest(value: unknown): Record<string, string> {
  if (value === undefined || value === '') return {};
  let parsed: unknown = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw badRequest('mapping must be valid JSON', 'INVALID_COLUMN_MAPPING');
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || Object.values(parsed).some((item) => typeof item !== 'string')) {
    throw unprocessable('mapping must be an object of field keys to column names', 'INVALID_COLUMN_MAPPING');
  }
  return parsed as Record<string, string>;
}

export const eventImportPreview = asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('Attach an .xlsx or .csv file in the "file" form field', 'FILE_REQUIRED');
  assertSupportedImportFile(req.file.buffer, req.file.originalname);
  sendSuccess(res, await previewEventImport(req.file, req.params.eventId, actorFromRequest(req),
    manualMappingFromRequest(req.body.mapping)), 'Import preview generated. Nothing has been imported yet.');
});

export const eventImportConfirm = asyncHandler(async (req, res) =>
  sendSuccess(res, await confirmImport(req.body.importId, req.params.eventId, actorFromRequest(req)), 'Import completed'));

export const eventImportHistory = asyncHandler(async (req, res) =>
  sendSuccess(res, await listImportHistory(req.params.eventId), 'Import history retrieved'));
