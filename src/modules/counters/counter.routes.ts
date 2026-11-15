import { Router } from 'express';
import { adminOnly } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './counter.controller';
import * as s from './counter.schemas';

export const adminCounterRoutes = Router();
adminCounterRoutes.use(adminOnly);
adminCounterRoutes.get('/', validate({ query: s.listCountersQuery }), c.listCounters);
adminCounterRoutes.post('/', validate({ body: s.createCounterSchema }), c.createCounter);
adminCounterRoutes.get('/:id', validate({ params: s.idParam }), c.getCounter);
adminCounterRoutes.put('/:id', validate({ params: s.idParam, body: s.updateCounterSchema }), c.updateCounter);
adminCounterRoutes.patch('/:id/status', validate({ params: s.idParam, body: s.counterStatusSchema }), c.setStatus);
adminCounterRoutes.post('/:id/reset-password', validate({ params: s.idParam, body: s.resetPasswordSchema }), c.resetPassword);
adminCounterRoutes.get('/:id/activity', validate({ params: s.idParam, query: s.counterActivityQuery }), c.activity);
