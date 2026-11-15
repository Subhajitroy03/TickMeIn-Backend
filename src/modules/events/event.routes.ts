import { Router } from 'express';
import { adminOnly } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { createEventHandler, getEventHandler, setEventStatusHandler, updateEventHandler } from './event.controller';
import { createEventSchema, eventStatusSchema, updateEventSchema } from './event.schemas';

export const eventRoutes = Router();
eventRoutes.use(adminOnly);
eventRoutes.post('/', validate({ body: createEventSchema }), createEventHandler);
eventRoutes.get('/', getEventHandler);
eventRoutes.put('/', validate({ body: updateEventSchema }), updateEventHandler);
eventRoutes.patch('/status', validate({ body: eventStatusSchema }), setEventStatusHandler);
