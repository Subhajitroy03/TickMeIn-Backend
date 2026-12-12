import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './report.controller';
import * as s from './report.schemas';

export const reportRoutes = Router();
reportRoutes.use(adminOnly);
reportRoutes.get('/summary', requirePermission('reports', 'view'), validate({ query: s.summaryQuery }), c.summary);
reportRoutes.get('/entries', requirePermission('reports', 'view'), validate({ query: s.entriesQuery }), c.entries);
reportRoutes.get('/attempts', requirePermission('reports', 'view'), validate({ query: s.attemptsQuery }), c.attempts);
reportRoutes.patch('/attempts/:id/status', requirePermission('reports', 'update'), validate({ params: s.attemptIdParam, body: s.updateAttemptStatusSchema }), c.updateAttemptStatus);
reportRoutes.get('/consolidated', requirePermission('reports', 'view'), validate({ query: s.consolidatedQuery }), c.consolidated);
reportRoutes.get('/counters', requirePermission('reports', 'view'), validate({ query: s.groupQuery }), c.counterWise);
reportRoutes.get('/operators', requirePermission('reports', 'view'), validate({ query: s.groupQuery }), c.operatorWise);
reportRoutes.get('/recent', requirePermission('reports', 'view'), validate({ query: s.recentQuery }), c.recent);
