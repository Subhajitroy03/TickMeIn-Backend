import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import * as svc from './access-control.service';

export const listPermissions = asyncHandler(async (_req, res) =>
  sendSuccess(res, await svc.listPermissions(), 'Permissions retrieved'));

export const listRoles = asyncHandler(async (_req, res) =>
  sendSuccess(res, await svc.listRoles(), 'Roles retrieved'));
export const getRole = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.getRole(req.params.id), 'Role retrieved'));
export const createRole = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.createRole(req.body, req.auth!.permissions!), 'Role created', 201));
export const updateRole = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.updateRole(req.params.id, req.body, req.auth!.permissions!), 'Role updated'));
export const deleteRole = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.deleteRole(req.params.id), 'Role deleted'));

export const listAdminUsers = asyncHandler(async (_req, res) =>
  sendSuccess(res, await svc.listAdminUsers(), 'Admin users retrieved'));
export const createAdminUser = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.createAdminUser(req.body, req.auth!.permissions!), 'Admin user created', 201));
export const updateAdminUser = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.updateAdminUser(
    req.params.id, req.body, req.auth!.sub, req.auth!.permissions!, req.auth!.isRootAdmin!,
  ), 'Admin user updated'));
export const deleteAdminUser = asyncHandler(async (req, res) =>
  sendSuccess(res, await svc.deleteAdminUser(req.params.id, req.auth!.sub, req.auth!.isRootAdmin!), 'Admin user deleted'));
