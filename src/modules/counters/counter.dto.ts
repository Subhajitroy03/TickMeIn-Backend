import type { Counter } from '../../db/schema';

/** The only way a counter leaves the service layer. Never includes password_hash. */
export const toCounterDto = (c: Counter, extra: Record<string, unknown> = {}) => ({
  id: c.id,
  eventId: c.eventId,
  counterId: c.counterId,
  deviceId: c.deviceId,
  loginId: c.loginId,
  assignedOperator: c.assignedOperator,
  isEnabled: c.isEnabled,
  liveStatus: c.liveStatus,
  allowMultipleSessions: c.allowMultipleSessions,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
  ...extra,
});
