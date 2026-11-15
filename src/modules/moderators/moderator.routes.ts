import { Router } from 'express';
import { adminOnly } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './moderator.controller';
import * as s from './moderator.schemas';

export const moderatorRoutes = Router();
moderatorRoutes.use(adminOnly);
moderatorRoutes.get('/', c.listModerators);
moderatorRoutes.post('/', validate({ body: s.createModeratorSchema }), c.createModerator);
moderatorRoutes.put('/:id', validate({ params: s.idParam, body: s.updateModeratorSchema }), c.updateModerator);
moderatorRoutes.delete('/:id', validate({ params: s.idParam }), c.deleteModerator);
