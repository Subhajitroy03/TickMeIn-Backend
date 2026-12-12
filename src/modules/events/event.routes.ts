import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { createEventHandler, getActiveEventHandler, getEventHandler, listEventsHandler, setEventStatusHandler, updateEventHandler } from './event.controller';
import { createEventSchema, eventIdParam, eventStatusSchema, updateEventSchema } from './event.schemas';

export const eventRoutes = Router();
eventRoutes.use(adminOnly);
eventRoutes.post('/', requirePermission('events', 'create'), validate({ body: createEventSchema }), createEventHandler);
eventRoutes.get('/', requirePermission('events', 'view'), listEventsHandler);
eventRoutes.get('/active', requirePermission('events', 'view'), getActiveEventHandler);
eventRoutes.get('/:id', requirePermission('events', 'view'), validate({ params: eventIdParam }), getEventHandler);
eventRoutes.put('/:id', requirePermission('events', 'update'), validate({ params: eventIdParam, body: updateEventSchema }), updateEventHandler);
eventRoutes.patch('/:id/status', requirePermission('events', 'manage'), validate({ params: eventIdParam, body: eventStatusSchema }), setEventStatusHandler);
