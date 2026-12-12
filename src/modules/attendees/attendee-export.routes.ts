import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { exportAttendees } from './attendee-export.controller';

export const attendeeExportRoutes = Router();
attendeeExportRoutes.use(adminOnly);
attendeeExportRoutes.use((_req, res, next) => {
  res.setHeader('Deprecation', 'true');
  next();
});
attendeeExportRoutes.get('/attendees', requirePermission('attendees', 'export'), exportAttendees);
