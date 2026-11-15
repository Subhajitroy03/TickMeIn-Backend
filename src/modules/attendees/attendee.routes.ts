import { Router } from 'express';
import { adminOnly } from '../../middleware/authenticate';
import { excelUpload } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import * as c from './attendee.controller';
import * as s from './attendee.schemas';

export const attendeeRoutes = Router();
attendeeRoutes.use(adminOnly);
attendeeRoutes.post('/import/preview', excelUpload, c.importPreview);
attendeeRoutes.post('/import/confirm', validate({ body: s.confirmImportSchema }), c.importConfirm);
attendeeRoutes.get('/', validate({ query: s.listAttendeesQuery }), c.list);
attendeeRoutes.post('/', validate({ body: s.createAttendeeSchema }), c.create);
attendeeRoutes.get('/:id', validate({ params: s.idParam }), c.get);
attendeeRoutes.put('/:id', validate({ params: s.idParam, body: s.updateAttendeeSchema }), c.update);
attendeeRoutes.delete('/:id', validate({ params: s.idParam }), c.remove);
attendeeRoutes.get('/:id/activity', validate({ params: s.idParam, query: s.activityQuery }), c.activity);
