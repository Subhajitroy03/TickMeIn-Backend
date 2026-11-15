import { pgEnum } from 'drizzle-orm/pg-core';

export const liveStatusEnum = pgEnum('live_status', ['ACTIVE', 'INACTIVE']);
export const sessionStatusEnum = pgEnum('session_status', ['ACTIVE', 'LOGGED_OUT', 'EXPIRED']);
export const eventStatusEnum = pgEnum('event_status', ['ACTIVE', 'INACTIVE']);
export const eventDayEnum = pgEnum('event_day', ['DAY_1', 'DAY_2']);

export type EventDay = (typeof eventDayEnum.enumValues)[number];
export type EventStatus = (typeof eventStatusEnum.enumValues)[number];
