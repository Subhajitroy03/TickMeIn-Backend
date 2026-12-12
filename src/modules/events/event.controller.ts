import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import { createEvent, getActiveEvent, getEventById, listEvents, setEventStatus, toEventDto, updateEvent } from './event.service';

export const createEventHandler = asyncHandler(async (req, res) =>
  sendSuccess(res, toEventDto(await createEvent(req.body)), 'Event created', 201));
export const listEventsHandler = asyncHandler(async (_req, res) =>
  sendSuccess(res, (await listEvents()).map(toEventDto), 'Events retrieved'));
export const getActiveEventHandler = asyncHandler(async (_req, res) => {
  const event = await getActiveEvent();
  sendSuccess(res, event ? toEventDto(event) : null, event ? 'Active event retrieved' : 'No active event');
});
export const getEventHandler = asyncHandler(async (req, res) =>
  sendSuccess(res, toEventDto(await getEventById(req.params.id)), 'Event retrieved'));
export const updateEventHandler = asyncHandler(async (req, res) =>
  sendSuccess(res, toEventDto(await updateEvent(req.params.id, req.body)), 'Event updated'));
export const setEventStatusHandler = asyncHandler(async (req, res) => {
  const e = await setEventStatus(req.params.id, req.body.status);
  sendSuccess(res, toEventDto(e), e.status === 'ACTIVE' ? 'Event activated' : 'Event deactivated');
});
