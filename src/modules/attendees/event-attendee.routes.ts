import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { excelUpload } from '../../middleware/upload';
import * as attendee from './attendee.controller';
import * as attendeeSchemas from './attendee.schemas';
import { eventAttendeeExport } from './attendee-export.controller';
import * as c from './attendee-config.controller';
import * as s from './attendee-config.schemas';
import { eventAuditHistory } from './event-audit.controller';
import { mailRoutes } from '../mail/mail.routes';

export const eventAttendeeRoutes = Router({ mergeParams: true });
eventAttendeeRoutes.use(adminOnly);

eventAttendeeRoutes.get('/attendee-config', requirePermission('attendees', 'view'),
  validate({ params: s.eventIdParam }), c.getConfig);
eventAttendeeRoutes.put('/attendee-config', requirePermission('attendees', 'configure'),
  validate({ params: s.eventIdParam, body: s.updateAttendeeConfigSchema }), c.updateConfig);

eventAttendeeRoutes.get('/attendee-fields', requirePermission('attendees', 'view'),
  validate({ params: s.eventIdParam, query: s.listFieldsQuery }), c.listFields);
eventAttendeeRoutes.post('/attendee-fields', requirePermission('attendees', 'manage_fields'),
  validate({ params: s.eventIdParam, body: s.createFieldSchema }), c.createField);
eventAttendeeRoutes.put('/attendee-fields/order', requirePermission('attendees', 'manage_fields'),
  validate({ params: s.eventIdParam, body: s.reorderFieldsSchema }), c.reorderFields);
eventAttendeeRoutes.patch('/attendee-fields/:fieldId', requirePermission('attendees', 'manage_fields'),
  validate({ params: s.eventIdParam.merge(s.fieldIdParam), body: s.updateFieldSchema }), c.updateField);
eventAttendeeRoutes.post('/attendee-fields/:fieldId/archive', requirePermission('attendees', 'manage_fields'),
  validate({ params: s.eventIdParam.merge(s.fieldIdParam) }), c.archiveField);
eventAttendeeRoutes.post('/attendee-fields/:fieldId/restore', requirePermission('attendees', 'manage_fields'),
  validate({ params: s.eventIdParam.merge(s.fieldIdParam) }), c.restoreField);

eventAttendeeRoutes.use('/mail', mailRoutes);
eventAttendeeRoutes.get('/audit', requirePermission('attendees', 'view'),
  validate({ params: s.eventIdParam, query: s.auditHistoryQuery }), eventAuditHistory);
eventAttendeeRoutes.get('/attendees/export', requirePermission('attendees', 'export'),
  validate({ params: s.eventIdParam, query: s.attendeeExportQuery }), eventAttendeeExport);

eventAttendeeRoutes.post('/order-ids/generate', requirePermission('attendees', 'generate_ids'),
  validate({ params: s.eventIdParam, body: s.generateOrderIdsSchema }), c.generateIds);
eventAttendeeRoutes.post('/order-ids/:orderId/void', requirePermission('attendees', 'generate_ids'),
  validate({ params: s.orderIdParam }), c.voidOrderId);

eventAttendeeRoutes.post('/attendees/import/preview', requirePermission('attendees', 'import'),
  excelUpload, validate({ params: s.eventIdParam }), attendee.eventImportPreview);
eventAttendeeRoutes.post('/attendees/import/confirm', requirePermission('attendees', 'import'),
  validate({ params: s.eventIdParam, body: attendeeSchemas.confirmImportSchema }), attendee.eventImportConfirm);
eventAttendeeRoutes.get('/attendees/import/history', requirePermission('attendees', 'import'),
  validate({ params: s.eventIdParam }), attendee.eventImportHistory);
eventAttendeeRoutes.get('/attendees', requirePermission('attendees', 'view'),
  validate({ params: s.eventIdParam, query: attendeeSchemas.eventAttendeeListQuery }), attendee.eventList);
eventAttendeeRoutes.post('/attendees', requirePermission('attendees', 'create'),
  validate({ params: s.eventIdParam, body: attendeeSchemas.createEventAttendeeSchema }), attendee.eventCreate);
eventAttendeeRoutes.get('/attendees/:id/activity', requirePermission('attendees', 'view'),
  validate({ params: s.eventIdParam.merge(attendeeSchemas.idParam), query: attendeeSchemas.activityQuery }), attendee.eventActivity);
eventAttendeeRoutes.get('/attendees/:id', requirePermission('attendees', 'view'),
  validate({ params: s.eventIdParam.merge(attendeeSchemas.idParam) }), attendee.eventGet);
eventAttendeeRoutes.put('/attendees/:id', requirePermission('attendees', 'update'),
  validate({ params: s.eventIdParam.merge(attendeeSchemas.idParam), body: attendeeSchemas.updateEventAttendeeSchema }), attendee.eventUpdate);
eventAttendeeRoutes.delete('/attendees/:id', requirePermission('attendees', 'delete'),
  validate({ params: s.eventIdParam.merge(attendeeSchemas.idParam) }), attendee.eventRemove);
eventAttendeeRoutes.post('/attendees/:id/restore', requirePermission('attendees', 'restore'),
  validate({ params: s.eventIdParam.merge(attendeeSchemas.idParam) }), attendee.eventRestore);
