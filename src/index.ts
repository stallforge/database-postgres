import { close } from './handlers/close.ts';
import { ping } from './handlers/ping.ts';
import { query } from './handlers/query.ts';
import { begin, commit, rollback, txQuery } from './handlers/transaction.ts';
import { closeAll } from './pool.ts';

export const handlers = { ping, query, begin, tx_query: txQuery, commit, rollback, close };

export default {
  async activate() {},
  async dispose() {
    await closeAll();
  },
};
