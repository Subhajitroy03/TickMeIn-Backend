import { env } from '../../config/env';
import { hit } from '../../middleware/rate-limit';
import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import { currentEventStatus, recordAttemptSafe } from '../audit/audit.service';
import { checkinHistory, lastAcceptedEntry, processCheckin, REJECTIONS, rejectionBody } from './checkin.service';
import { clock } from '../../utils/clock';

export const createCheckin = asyncHandler(async (req, res) => {
  const { counter, session } = req.counterCtx!;
  const { orderId, idempotencyKey } = req.body as { orderId: string; idempotencyKey: string };

  // Per-counter shared rate limit. A flood is audited (RATE_LIMITED) and rejected before touching entries.
  const rl = await hit(`checkin:${counter.id}`, 60, env.RATE_LIMIT_CHECKIN_PER_MIN);
  if (!rl.allowed) {
    const ev = await currentEventStatus().catch(() => null);
    await recordAttemptSafe({
      status: 'RATE_LIMITED', submittedOrderId: orderId, counterId: counter.id, sessionId: session.id,
      operatorName: counter.assignedOperator, deviceId: counter.deviceId, counterIdentifier: counter.counterId,
      eventId: ev?.id, eventStatus: ev?.status, attemptedAt: clock.now(),
    });
    res.setHeader('Retry-After', String(rl.resetInSec));
    return res.status(REJECTIONS.RATE_LIMITED.http).json(rejectionBody('RATE_LIMITED'));
  }

  const out = await processCheckin({ counterUuid: counter.id, sessionId: session.id, orderId, idempotencyKey });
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
