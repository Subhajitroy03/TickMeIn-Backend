import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { excelUpload } from '../../middleware/upload';
import { validate } from '../../middleware/validate';
import * as c from './attendee.controller';
import * as s from './attendee.schemas';

export const attendeeRoutes = Router();
attendeeRoutes.use(adminOnly);
attendeeRoutes.use((_req, res, next) => {
  res.setHeader('Deprecation', 'true');
  next();
});
attendeeRoutes.post('/import/preview', requirePermission('attendees', 'import'), excelUpload, c.importPreview);
attendeeRoutes.post('/import/confirm', requirePermission('attendees', 'import'), validate({ body: s.confirmImportSchema }), c.importConfirm);
attendeeRoutes.get('/', requirePermission('attendees', 'view'), validate({ query: s.listAttendeesQuery }), c.list);
attendeeRoutes.post('/', requirePermission('attendees', 'create'), validate({ body: s.createAttendeeSchema }), c.create);
attendeeRoutes.get('/:id', requirePermission('attendees', 'view'), validate({ params: s.idParam }), c.get);
attendeeRoutes.put('/:id', requirePermission('attendees', 'update'), validate({ params: s.idParam, body: s.updateAttendeeSchema }), c.update);
attendeeRoutes.delete('/:id', requirePermission('attendees', 'delete'), validate({ params: s.idParam }), c.remove);
attendeeRoutes.get('/:id/activity', requirePermission('attendees', 'view'), validate({ params: s.idParam, query: s.activityQuery }), c.activity);
