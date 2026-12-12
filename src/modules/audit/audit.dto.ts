import type { CheckinAttempt, Entry } from '../../db/schema';
import { formatInTimeZone } from '../../utils/time';

export const entryDto = (e: Entry, tz = 'Asia/Kolkata') => ({
  id: e.id,
  attendeeId: e.attendeeId,
  eventId: e.eventId,
  orderId: e.orderIdSnapshot,
  attendeeName: e.attendeeNameSnapshot,
  counterId: e.counterIdentifierSnapshot,
  deviceId: e.deviceIdSnapshot,
  operator: e.operatorNameSnapshot,
  scannedAt: formatInTimeZone(e.scannedAt, tz),
});

export const attemptDto = (a: CheckinAttempt, tz = 'Asia/Kolkata') => ({
  id: a.id,
  status: a.status,
  accepted: a.status === 'ACCEPTED',
  rejectionReason: a.rejectionReason,
  submittedOrderId: a.submittedOrderId,
  submittedScanId: a.submittedScanId,
  attendeeId: a.attendeeId,
  eventId: a.eventId,
  eventStatusAtAttempt: a.eventStatusAtAttempt,
  counterId: a.counterIdentifierSnapshot,
  deviceId: a.deviceIdSnapshot,
  operator: a.operatorNameSnapshot,
  entryId: a.entryId,
  attemptedAt: formatInTimeZone(a.attemptedAt, tz),
});
