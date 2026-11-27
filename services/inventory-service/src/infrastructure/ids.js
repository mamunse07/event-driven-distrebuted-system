import { v7 as uuidv7 } from 'uuid';

export const ids = { messageId: () => uuidv7(), movementId: () => uuidv7() };
export const systemClock = { now: () => new Date() };
