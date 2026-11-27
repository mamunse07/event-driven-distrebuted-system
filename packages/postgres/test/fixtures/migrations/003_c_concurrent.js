import { createIndexConcurrently } from '../../../src/index.js';

export const up = async (pgm) => {
  pgm.noTransaction();
  await createIndexConcurrently(pgm, 'a_concurrent_idx', 'ON a (id)');
};
