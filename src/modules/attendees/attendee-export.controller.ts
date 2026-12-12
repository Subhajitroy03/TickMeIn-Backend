import type { Response } from 'express';
import { AppError } from '../../utils/app-error';
import { asyncHandler } from '../../utils/async-handler';
import { attendeeExportQuery } from './attendee-config.schemas';
import { getAttendeeExportBuffer, getEventAttendeeExport } from './attendee-export.service';
import type { AdminActor } from './event-audit.service';

export const exportAttendees = asyncHandler(async (req, res: Response) => {
  try {
    const actor: AdminActor = {
      id: req.auth!.isRootAdmin ? null : req.auth!.sub,
      identifier: req.auth!.isRootAdmin ? req.auth!.sub.toLowerCase() : req.auth!.sub,
    };
    const buffer = await getAttendeeExportBuffer(actor);
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="attendees-${stamp}.xlsx"`);
    res.status(200).send(buffer);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(500, 'ATTENDEE_EXPORT_FAILED', 'Could not generate the attendee export');
  }
});

const safeFilePart = (value: string) =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'event';

export const eventAttendeeExport = asyncHandler(async (req, res: Response) => {
  try {
    const actor: AdminActor = {
      id: req.auth!.isRootAdmin ? null : req.auth!.sub,
      identifier: req.auth!.isRootAdmin ? req.auth!.sub.toLowerCase() : req.auth!.sub,
    };
    const options = attendeeExportQuery.parse(req.query);
    const { buffer, eventName } = await getEventAttendeeExport(
      req.params.eventId,
      options.includeArchivedAttendees,
      options.includeArchivedFields,
      actor,
    );
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFilePart(eventName)}-attendees-${stamp}.xlsx"`);
    res.status(200).send(buffer);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(500, 'ATTENDEE_EXPORT_FAILED', 'Could not generate the event attendee export');
  }
});
