import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import { auditHistoryQuery } from './attendee-config.schemas';
import { listEventAuditHistory } from './event-audit.service';

export const eventAuditHistory = asyncHandler(async (req, res) =>
  sendSuccess(res,
    await listEventAuditHistory(req.params.eventId, auditHistoryQuery.parse(req.query)),
    'Event audit history retrieved'));
