import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { withServer } from './support/fixture.ts';
import { rejectsWith } from './support/plugin.ts';

const env = await withServer();
if (env) {
  describe('transactions on a real server', () => {
    const q = (tx: string, sql: string, params?: unknown[], mode = 'all') =>
      env.plugin.call('tx_query', { tx, sql, params, mode });
    const count = async () =>
      (
        await env.plugin.call('query', {
          connection: env.connection,
          role: 'owner',
          sql: 'SELECT count(*)::int AS n FROM t',
          mode: 'one',
        })
      ).rows[0].n;

    test('rollback leaves no row, commit keeps it, finished handles answer not_found or false', async () => {
      const { connection, plugin } = env;
      await plugin.call('query', { connection, role: 'owner', sql: 'CREATE TABLE t (a int)', mode: 'run' });
      const a = (await plugin.call('begin', { connection, role: 'owner' })).tx;
      assert.match(a, /^tx_[0-9a-f-]{36}$/);
      await q(a, 'INSERT INTO t VALUES (?)', [1], 'run');
      assert.equal((await plugin.call('rollback', { tx: a })).rolled_back, true);
      assert.equal(await count(), 0);
      const b = (await plugin.call('begin', { connection, role: 'owner' })).tx;
      await q(b, 'INSERT INTO t VALUES (?)', [2], 'run');
      assert.deepEqual(await plugin.call('commit', { tx: b }), { committed: true });
      assert.equal(await count(), 1);
      for (const tx of [a, b, 'tx_unknown']) {
        assert.equal((await rejectsWith(plugin.call('commit', { tx }))).code, 'not_found');
        assert.equal((await rejectsWith(q(tx, 'SELECT 1', undefined, 'one'))).code, 'not_found');
        assert.deepEqual(await plugin.call('rollback', { tx }), { rolled_back: false });
      }
    });

    test('21 simultaneous begin calls: the 21st fails tx_limit and the 20 can finish', async () => {
      const { connection, plugin } = env;
      const results = await Promise.allSettled(Array.from({ length: 21 }, () => plugin.call('begin', { connection })));
      const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(failed.length, 1);
      assert.equal(failed[0].reason.code, 'unavailable');
      assert.equal(failed[0].reason.details?.reason, 'tx_limit');
      const opened = (results.filter((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{ tx: string }>[]).map(
        (r) => r.value.tx,
      );
      assert.equal(opened.length, 20);
      await Promise.all(opened.map((tx) => plugin.call('rollback', { tx })));
      const again = (await plugin.call('begin', { connection })).tx;
      await plugin.call('rollback', { tx: again });
    });

    test('isolation, lock timeout and statement timeout show in SHOW', async () => {
      const { connection, plugin } = env;
      const tx = (
        await plugin.call('begin', {
          connection,
          isolation: 'serializable',
          lock_timeout_ms: 1234,
          statement_timeout_ms: 4321,
        })
      ).tx;
      const { rows } = await q(
        tx,
        "SELECT current_setting('transaction_isolation') AS iso, current_setting('lock_timeout') AS lt, current_setting('statement_timeout') AS st",
        undefined,
        'one',
      );
      await plugin.call('rollback', { tx });
      assert.deepEqual(rows[0], { iso: 'serializable', lt: '1234ms', st: '4321ms' });
    });

    test('a scope sets app.tenant and app.store inside the transaction only; a bad scope id fails', async () => {
      const { connection, plugin } = env;
      const tx = (await plugin.call('begin', { connection, scope: { tenant_id: 'tenant-1', store_id: 'store.2' } })).tx;
      const inside = await q(
        tx,
        "SELECT current_setting('app.tenant', true) AS t, current_setting('app.store', true) AS s",
        undefined,
        'one',
      );
      assert.deepEqual(inside.rows[0], { t: 'tenant-1', s: 'store.2' });
      await plugin.call('rollback', { tx });
      const plain = (await plugin.call('begin', { connection })).tx;
      const outside = await q(plain, "SELECT current_setting('app.tenant', true) AS t", undefined, 'one');
      await plugin.call('rollback', { tx: plain });
      assert.ok(!outside.rows[0].t);
      for (const scope of [
        { tenant_id: "a'b", store_id: 's' },
        { tenant_id: 'a b', store_id: 's' },
      ]) {
        const error = await rejectsWith(plugin.call('begin', { connection, scope }));
        assert.equal(error.code, 'bad_input');
      }
    });

    test('tx_query with timeout_ms times out and keeps the transaction usable after rollback', async () => {
      const { connection, plugin } = env;
      const tx = (await plugin.call('begin', { connection })).tx;
      const error = await rejectsWith(
        plugin.call('tx_query', { tx, sql: 'SELECT pg_sleep(3)', mode: 'one', timeout_ms: 100 }),
      );
      assert.equal(error.details?.reason, 'statement_timeout');
      assert.equal((await plugin.call('rollback', { tx })).rolled_back, true);
    });
  });
}
