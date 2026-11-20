import { Router } from 'express';
import { adminOnly } from '../../middleware/authenticate';
import { exportAttendees } from './attendee-export.controller';

export const attendeeExportRoutes = Router();
attendeeExportRoutes.use(adminOnly);
attendeeExportRoutes.get('/attendees', exportAttendees);
