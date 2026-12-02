import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { withTimerCheck } from '#sdk/testkit';
import plugin, { handlers } from '../src/index.ts';
import { openTxCount, setIdleLimitForTests } from '../src/pool.ts';
import { withServer } from './support/fixture.ts';
import { openPlugin, rejectsWith } from './support/plugin.ts';

const env = await withServer();
if (env) {
  describe('lifecycle', () => {
    test('close rolls back open transactions, ends every pool and answers 0 the second time', async () => {
      const { connection, database } = env;
      const loaded = await openPlugin();
      await loaded.call('query', { connection, sql: 'SELECT 1', mode: 'one' });
      await loaded.call('query', { connection, role: 'owner', sql: 'CREATE TABLE c (a int)', mode: 'run' });
      const tx = (await loaded.call('begin', { connection, role: 'owner' })).tx;
      await loaded.call('tx_query', { tx, sql: 'INSERT INTO c VALUES (1)', mode: 'run' });
      const first = await loaded.call('close', {});
      assert.equal(first.closed, 2);
      assert.deepEqual(await loaded.call('close', {}), { closed: 0 });
      assert.equal((await rejectsWith(loaded.call('commit', { tx }))).code, 'not_found');
      const check = await loaded.call('query', {
        connection,
        role: 'owner',
        sql: 'SELECT count(*)::int AS n FROM c',
        mode: 'one',
      });
      assert.equal(check.rows[0].n, 0);
      await loaded.close();
      const live = await env.server.admin('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1', [
        database.database,
      ]);
      assert.equal(live.rows[0].n, 0);
    });

    test('dispose ends every pool and leaves no timer', async () => {
      await withTimerCheck(async () => {
        const loaded = await openPlugin();
        const tx = (await loaded.call('begin', { connection: env.connection })).tx;
        await loaded.call('tx_query', { tx, sql: 'SELECT 1', mode: 'one' });
        const result = await loaded.close();
        assert.deepEqual(result.errors ?? [], []);
      });
    });

    test('a handle idle past the limit is rolled back and answers not_found', async () => {
      setIdleLimitForTests(150);
      try {
        const tx = ((await handlers.begin({ connection: env.connection })) as { tx: string }).tx;
        assert.equal(openTxCount(), 1);
        await new Promise((resolve) => setTimeout(resolve, 600));
        assert.equal(openTxCount(), 0);
        await assert.rejects(handlers.commit({ tx }), (e: { code: string }) => e.code === 'not_found');
      } finally {
        setIdleLimitForTests(30_000);
        await plugin.dispose();
      }
    });
  });
}
