import { asyncHandler } from '../../utils/async-handler';
import { sendSuccess } from '../../utils/response';
import { createEvent, getEvent, setEventStatus, toEventDto, updateEvent } from './event.service';

export const createEventHandler = asyncHandler(async (req, res) =>
  sendSuccess(res, toEventDto(await createEvent(req.body)), 'Event created', 201));
export const getEventHandler = asyncHandler(async (_req, res) => sendSuccess(res, toEventDto(await getEvent()), 'Event retrieved'));
export const updateEventHandler = asyncHandler(async (req, res) => sendSuccess(res, toEventDto(await updateEvent(req.body)), 'Event updated'));
export const setEventStatusHandler = asyncHandler(async (req, res) => {
  const e = await setEventStatus(req.body.status);
  sendSuccess(res, toEventDto(e), e.status === 'ACTIVE' ? 'Event activated' : 'Event deactivated');
});
