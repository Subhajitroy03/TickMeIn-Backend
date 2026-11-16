import { Router } from 'express';
import { adminOnly, counterOnly } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './auth.controller';
import { adminLoginSchema, counterLoginSchema } from './auth.schemas';

export const authRoutes = Router();
authRoutes.post('/admin/login', validate({ body: adminLoginSchema }), c.adminLogin);
authRoutes.get('/admin/me', adminOnly, c.adminMe);
authRoutes.post('/counter/login',
  validate({ body: counterLoginSchema }), c.counterLogin);
authRoutes.post('/counter/logout', counterOnly, c.counterLogout);
authRoutes.get('/counter/me', counterOnly, c.counterMe);
