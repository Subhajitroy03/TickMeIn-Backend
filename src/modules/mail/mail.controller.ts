import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import type { AdminActor } from '../attendees/event-audit.service';
import * as campaignSvc from './mail-campaign.service';
import { processCampaignBatch } from './mail-processor.service';
import { getEventTemplateVariables } from './mail-template.service';

const actorFromRequest = (req: Express.Request): AdminActor => ({
  id: req.auth!.isRootAdmin ? null : req.auth!.sub,
  identifier: req.auth!.isRootAdmin ? req.auth!.sub.toLowerCase() : req.auth!.sub,
});

export const getReadiness = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.getMailReadiness(req.params.eventId), 'Mail readiness retrieved'));

export const getVariables = asyncHandler(async (req, res) => {
  const { event, variables } = await getEventTemplateVariables(req.params.eventId);
  return sendSuccess(res, {
    eventId: event.id,
    codeFormat: event.codeFormat,
    variables,
  }, 'Mail template variables retrieved');
});

export const previewMail = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.previewMailTemplate(req.params.eventId, req.body), 'Mail preview generated'));

export const sendTest = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.sendTestMail(req.params.eventId, req.body, actorFromRequest(req)), 'Test email accepted by SMTP'));

export const createCampaign = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.createCampaign(req.params.eventId, req.body, actorFromRequest(req)), 'Email campaign created', 201));

export const listCampaigns = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.listCampaigns(req.params.eventId, req.query as never), 'Email campaigns retrieved'));

export const getCampaign = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.getCampaignDetails(req.params.eventId, req.params.campaignId), 'Email campaign retrieved'));

export const listRecipients = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.listCampaignRecipients(req.params.eventId, req.params.campaignId, req.query as never), 'Campaign recipients retrieved'));

export const startCampaign = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.startCampaign(req.params.eventId, req.params.campaignId, actorFromRequest(req)), 'Email campaign started'));

export const processCampaign = asyncHandler(async (req, res) => {
  const result = await processCampaignBatch(req.params.eventId, req.params.campaignId, actorFromRequest(req), req.body);
  return sendSuccess(res, result, result.message);
});

export const pauseCampaign = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.pauseCampaign(req.params.eventId, req.params.campaignId, actorFromRequest(req)), 'Email campaign paused'));

export const resumeCampaign = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.resumeCampaign(req.params.eventId, req.params.campaignId, actorFromRequest(req)), 'Email campaign resumed'));

export const cancelCampaign = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.cancelCampaign(req.params.eventId, req.params.campaignId, actorFromRequest(req)), 'Email campaign cancelled'));

export const retryCampaign = asyncHandler(async (req, res) =>
  sendSuccess(res, await campaignSvc.retryFailedRecipients(req.params.eventId, req.params.campaignId, actorFromRequest(req)), 'Failed recipients queued for retry'));
