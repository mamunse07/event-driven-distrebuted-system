import { v7 as uuidv7 } from 'uuid';

/**
 * IdGenerator port. UUIDv7 is time-ordered: new rows land at the end of the
 * B-tree index instead of random pages (better insert locality than v4).
 */
export const ids = {
  orderId: () => `ord_${uuidv7()}`,
  messageId: () => uuidv7(),
};

export const systemClock = { now: () => new Date() };
