import { Router } from 'express';
import { adminOnly } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './report.controller';
import * as s from './report.schemas';

export const reportRoutes = Router();
reportRoutes.use(adminOnly);
reportRoutes.get('/summary', validate({ query: s.summaryQuery }), c.summary);            // overall / dashboard (+ ?eventDay= for a single day)
reportRoutes.get('/day/:day', validate({ params: s.dayParam }), c.dayReport);             // Day 1 / Day 2 report
reportRoutes.get('/entries', validate({ query: s.entriesQuery }), c.entries);             // entry transactions (+ attendee entry history via ?orderId=)
reportRoutes.get('/attempts', validate({ query: s.attemptsQuery }), c.attempts);          // accepted + rejected attempts (rejected report via ?result=REJECTED)
reportRoutes.patch('/attempts/:id/status', validate({ params: s.attemptIdParam, body: s.updateAttemptStatusSchema }), c.updateAttemptStatus);
reportRoutes.get('/consolidated', validate({ query: s.consolidatedQuery }), c.consolidated); // per-attendee consolidated report
reportRoutes.get('/counters', validate({ query: s.groupQuery }), c.counterWise);
reportRoutes.get('/operators', validate({ query: s.groupQuery }), c.operatorWise);
reportRoutes.get('/recent', validate({ query: s.recentQuery }), c.recent);
