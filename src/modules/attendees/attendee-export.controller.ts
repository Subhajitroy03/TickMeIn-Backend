import type { Response } from 'express';
import { AppError } from '../../utils/app-error';
import { asyncHandler } from '../../utils/async-handler';
import { getAttendeeExportBuffer } from './attendee-export.service';

export const exportAttendees = asyncHandler(async (_req, res: Response) => {
  try {
    const buffer = await getAttendeeExportBuffer();
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="attendees-${stamp}.xlsx"`);
    res.status(200).send(buffer);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(500, 'ATTENDEE_EXPORT_FAILED', 'Could not generate the attendee export');
  }
});
