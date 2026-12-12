import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { db } from '../config/database';
import { counterMe } from '../modules/auth/auth.controller';
import { authRoutes } from '../modules/auth/auth.routes';
import { attendeeRoutes } from '../modules/attendees/attendee.routes';
import { adminCounterRoutes } from '../modules/counters/counter.routes';
import { eventRoutes } from '../modules/events/event.routes';
import { checkinRoutes } from '../modules/checkins/checkin.routes';
import { reportRoutes } from '../modules/reports/report.routes';
import { adminUserRoutes, permissionRoutes, roleRoutes } from '../modules/access-control/access-control.routes';
import { counterOnly } from '../middleware/authenticate';
import { sendSuccess } from '../utils/response';
import { asyncHandler } from '../utils/async-handler';
import { attendeeExportRoutes } from '../modules/attendees/attendee-export.routes';
import { eventAttendeeRoutes } from '../modules/attendees/event-attendee.routes';

export const apiRouter = Router();

apiRouter.get('/health', asyncHandler(async (_req, res) => {
  try {
    await db.execute(sql`select 1`);
    sendSuccess(res, { status: 'ok', database: 'up', time: new Date().toISOString() }, 'Healthy');
  } catch {
    res.status(503).json({ success: false, message: 'Database unavailable', error: { code: 'DB_UNAVAILABLE' } });
  }
}));

apiRouter.use('/auth', authRoutes);
apiRouter.use('/admin/attendees', attendeeRoutes);
apiRouter.use('/admin/counters', adminCounterRoutes);
apiRouter.use('/admin/events/:eventId', eventAttendeeRoutes);
apiRouter.use('/admin/events', eventRoutes);
apiRouter.use('/admin/permissions', permissionRoutes);
apiRouter.use('/admin/roles', roleRoutes);
apiRouter.use('/admin/users', adminUserRoutes);
apiRouter.use('/admin/export', attendeeExportRoutes);
apiRouter.get('/counters/me', counterOnly, counterMe);
apiRouter.use('/checkins', checkinRoutes);
apiRouter.use('/reports', reportRoutes);
