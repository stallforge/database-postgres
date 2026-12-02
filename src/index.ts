import { ping } from './handlers/ping.ts';
import { query } from './handlers/query.ts';
import { closeAll } from './pool.ts';

export const handlers = { ping, query };

export default {
  async activate() {},
  async dispose() {
    await closeAll();
  },
};
