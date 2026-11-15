import { Router } from 'express';
import { env } from '../../config/env';
import { adminOnly, counterOnly } from '../../middleware/authenticate';
import { clientIp, rateLimit } from '../../middleware/rate-limit';
import { validate } from '../../middleware/validate';
import * as c from './auth.controller';
import { adminLoginSchema, counterLoginSchema } from './auth.schemas';

const loginLimit = { windowSec: env.RATE_LIMIT_LOGIN_WINDOW_MIN * 60, max: env.RATE_LIMIT_LOGIN_MAX };

export const authRoutes = Router();
authRoutes.post('/admin/login', rateLimit({ name: 'admin-login', ...loginLimit }), validate({ body: adminLoginSchema }), c.adminLogin);
authRoutes.get('/admin/me', adminOnly, c.adminMe);
authRoutes.post('/counter/login',
  rateLimit({ name: 'counter-login', ...loginLimit, key: (req) => `${clientIp(req)}:${String(req.body?.loginId ?? '').toLowerCase().slice(0, 100)}` }),
  validate({ body: counterLoginSchema }), c.counterLogin);
authRoutes.post('/counter/logout', counterOnly, c.counterLogout);
authRoutes.get('/counter/me', counterOnly, c.counterMe);
