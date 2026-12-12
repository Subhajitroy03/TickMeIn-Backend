import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './counter.controller';
import * as s from './counter.schemas';

export const adminCounterRoutes = Router();
adminCounterRoutes.use(adminOnly);
adminCounterRoutes.get('/', requirePermission('counters', 'view'), validate({ query: s.listCountersQuery }), c.listCounters);
adminCounterRoutes.post('/', requirePermission('counters', 'create'), validate({ body: s.createCounterSchema }), c.createCounter);
adminCounterRoutes.get('/:id', requirePermission('counters', 'view'), validate({ params: s.idParam }), c.getCounter);
adminCounterRoutes.put('/:id', requirePermission('counters', 'update'), validate({ params: s.idParam, body: s.updateCounterSchema }), c.updateCounter);
adminCounterRoutes.patch('/:id/status', requirePermission('counters', 'manage'), validate({ params: s.idParam, body: s.counterStatusSchema }), c.setStatus);
adminCounterRoutes.post('/:id/reset-password', requirePermission('counters', 'manage'), validate({ params: s.idParam, body: s.resetPasswordSchema }), c.resetPassword);
adminCounterRoutes.get('/:id/activity', requirePermission('counters', 'view'), validate({ params: s.idParam, query: s.counterActivityQuery }), c.activity);
