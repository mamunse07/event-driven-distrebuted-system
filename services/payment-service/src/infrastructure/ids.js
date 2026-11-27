import { v7 as uuidv7 } from 'uuid';

export const ids = { messageId: () => uuidv7(), paymentId: () => `pay_${uuidv7()}`, refundId: () => `rf_${uuidv7()}` };
export const systemClock = { now: () => new Date() };
