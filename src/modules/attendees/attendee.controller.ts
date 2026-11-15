import { badRequest } from '../../utils/app-error';
import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import * as svc from './attendee.service';
import { assertXlsxMagic, confirmImport, previewImport } from './import.service';

export const list = asyncHandler(async (req, res) => sendSuccess(res, await svc.listAttendees(req.query as never), 'Attendees retrieved'));
export const get = asyncHandler(async (req, res) => sendSuccess(res, await svc.getAttendeeDetails(req.params.id), 'Attendee retrieved'));
export const create = asyncHandler(async (req, res) => sendSuccess(res, await svc.createAttendee(req.body), 'Attendee created', 201));
export const update = asyncHandler(async (req, res) => sendSuccess(res, await svc.updateAttendee(req.params.id, req.body), 'Attendee updated'));
export const remove = asyncHandler(async (req, res) => sendSuccess(res, await svc.deleteAttendee(req.params.id), 'Attendee deleted'));
export const activity = asyncHandler(async (req, res) => sendSuccess(res, await svc.attendeeActivity(req.params.id, req.query as never), 'Attendee activity retrieved'));

export const importPreview = asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('Attach an .xlsx file in the "file" form field', 'FILE_REQUIRED');
  assertXlsxMagic(req.file.buffer);
  sendSuccess(res, await previewImport(req.file), 'Import preview generated. Nothing has been imported yet.');
});

export const importConfirm = asyncHandler(async (req, res) =>
  sendSuccess(res, await confirmImport(req.body.importId), 'Import completed'));
