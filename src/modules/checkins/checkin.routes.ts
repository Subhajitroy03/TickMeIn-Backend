import { Router } from 'express';
import { authenticateToken, authorize, requireCounterSession } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { createCheckin, history, lastAccepted } from './checkin.controller';
import { checkinSchema, historyQuery } from './checkin.schemas';

export const checkinRoutes = Router();
// Failures that identify a counter (disabled / logged-out / expired session) are audited as attempts.
checkinRoutes.post('/', authenticateToken, authorize('counter'), requireCounterSession({ auditCheckin: true }), validate({ body: checkinSchema }), createCheckin);
checkinRoutes.get('/history', authenticateToken, authorize('counter'), requireCounterSession(), validate({ query: historyQuery }), history);
checkinRoutes.get('/last-accepted', authenticateToken, authorize('counter'), requireCounterSession(), lastAccepted);
