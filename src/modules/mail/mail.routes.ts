import { Router } from 'express';
import { adminOnly, requirePermission } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import * as c from './mail.controller';
import * as s from './mail.schemas';

export const mailRoutes = Router({ mergeParams: true });
mailRoutes.use(adminOnly);

mailRoutes.get('/readiness', requirePermission('attendees', 'mail'),
  validate({ params: s.eventIdParam }), c.getReadiness);

mailRoutes.get('/variables', requirePermission('attendees', 'mail'),
  validate({ params: s.eventIdParam }), c.getVariables);

mailRoutes.post('/preview', requirePermission('attendees', 'mail'),
  validate({ params: s.eventIdParam, body: s.previewMailSchema }), c.previewMail);

mailRoutes.post('/test', requirePermission('attendees', 'mail'),
  validate({ params: s.eventIdParam, body: s.testMailSchema }), c.sendTest);

mailRoutes.post('/campaigns', requirePermission('attendees', 'mail'),
  validate({ params: s.eventIdParam, body: s.createCampaignSchema }), c.createCampaign);

mailRoutes.get('/campaigns', requirePermission('attendees', 'mail'),
  validate({ params: s.eventIdParam, query: s.listCampaignsQuery }), c.listCampaigns);

mailRoutes.get('/campaigns/:campaignId', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam }), c.getCampaign);

mailRoutes.get('/campaigns/:campaignId/recipients', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam, query: s.listRecipientsQuery }), c.listRecipients);

mailRoutes.post('/campaigns/:campaignId/start', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam }), c.startCampaign);

mailRoutes.post('/campaigns/:campaignId/process', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam, body: s.processCampaignSchema }), c.processCampaign);

mailRoutes.post('/campaigns/:campaignId/pause', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam }), c.pauseCampaign);

mailRoutes.post('/campaigns/:campaignId/resume', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam }), c.resumeCampaign);

mailRoutes.post('/campaigns/:campaignId/cancel', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam }), c.cancelCampaign);

mailRoutes.post('/campaigns/:campaignId/retry', requirePermission('attendees', 'mail'),
  validate({ params: s.campaignIdParam }), c.retryCampaign);
