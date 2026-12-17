import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import { checkinHistory, lastAcceptedEntry, listAttendeeOrderIds, processCheckin } from './checkin.service';

export const createCheckin = asyncHandler(async (req, res) => {
  const auth = req.auth!;
  const { scanId, eventId, idempotencyKey } = req.body as { scanId: string; eventId?: string; idempotencyKey: string };

  const out = await processCheckin({
    counterUuid: auth.sub,
    sessionId: auth.sid,
    tokenJti: auth.jti,
    scanId,
    eventId,
    idempotencyKey,
  });
  return res.status(out.httpStatus).json(out.body);
});

export const history = asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return sendSuccess(res, await checkinHistory(req.counterCtx!.counter.id, req.query as never), 'Check-in history retrieved');
});
export const lastAccepted = asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return sendSuccess(res, await lastAcceptedEntry(req.counterCtx!.counter.id), 'Last accepted entry retrieved');
});
export const attendeeOrderIds = asyncHandler(async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return sendSuccess(res, await listAttendeeOrderIds(_req.counterCtx!.counter.eventId), 'Attendee lookup list retrieved');
});
