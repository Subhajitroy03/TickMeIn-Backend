import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './access-control.controller';
import * as s from './access-control.schemas';

export const permissionRoutes = Router();
permissionRoutes.use(adminOnly);
permissionRoutes.get('/', requirePermission('roles', 'view'), c.listPermissions);

export const roleRoutes = Router();
roleRoutes.use(adminOnly);
roleRoutes.get('/', requirePermission('roles', 'view'), c.listRoles);
roleRoutes.post('/', requirePermission('roles', 'manage'), validate({ body: s.createRoleSchema }), c.createRole);
roleRoutes.get('/:id', requirePermission('roles', 'view'), validate({ params: s.roleIdParam }), c.getRole);
roleRoutes.put('/:id', requirePermission('roles', 'manage'), validate({ params: s.roleIdParam, body: s.updateRoleSchema }), c.updateRole);
roleRoutes.delete('/:id', requirePermission('roles', 'manage'), validate({ params: s.roleIdParam }), c.deleteRole);

export const adminUserRoutes = Router();
adminUserRoutes.use(adminOnly);
adminUserRoutes.get('/', requirePermission('users', 'view'), c.listAdminUsers);
adminUserRoutes.post('/', requirePermission('users', 'manage'), validate({ body: s.createAdminUserSchema }), c.createAdminUser);
adminUserRoutes.put('/:id', requirePermission('users', 'manage'), validate({ params: s.userIdParam, body: s.updateAdminUserSchema }), c.updateAdminUser);
adminUserRoutes.delete('/:id', requirePermission('users', 'manage'), validate({ params: s.userIdParam }), c.deleteAdminUser);
