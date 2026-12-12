import { Router } from 'express';
import { authenticateToken, authorize, requireCounterSession } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { attendeeOrderIds, createCheckin, history, lastAccepted } from './checkin.controller';
import { checkinSchema, historyQuery, manualCheckinSchema } from './checkin.schemas';

export const checkinRoutes = Router();
// Failures that identify a counter (disabled / logged-out / expired session) are audited as attempts.
checkinRoutes.post('/', authenticateToken, authorize('counter'), requireCounterSession({ auditCheckin: true }), validate({ body: checkinSchema }), createCheckin);
checkinRoutes.post('/manual', authenticateToken, authorize('counter'), requireCounterSession({ auditCheckin: true }), validate({ body: manualCheckinSchema }), createCheckin);
checkinRoutes.get('/attendees', authenticateToken, authorize('counter'), requireCounterSession(), attendeeOrderIds);
checkinRoutes.get('/history', authenticateToken, authorize('counter'), requireCounterSession(), validate({ query: historyQuery }), history);
checkinRoutes.get('/last-accepted', authenticateToken, authorize('counter'), requireCounterSession(), lastAccepted);
