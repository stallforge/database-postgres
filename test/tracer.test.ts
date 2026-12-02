import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { DRIVER_NODE_BUILTINS, scan } from '#sdk/scan';
import { withTimerCheck } from '#sdk/testkit';
import { buildOnce } from '../tools/build.mjs';
import { plainConnection, startPostgres } from './support/pg-server.mjs';
import { distDir, ensureBuilt, openPlugin, rejectsWith, root } from './support/plugin.ts';

describe('the built bundle', () => {
  test('passes the driver scan profile, fails the default scan and imports only allowed built-ins', () => {
    ensureBuilt();
    const text = fs.readFileSync(path.join(distDir, 'index.mjs'), 'utf8');
    assert.equal(scan(text, { capabilities: [], profile: 'database-driver' }).ok, true);
    assert.equal(scan(text, { capabilities: [] }).ok, false);
    const listed = JSON.parse(fs.readFileSync(path.join(root, 'dist/builtins.json'), 'utf8')) as string[];
    const plain = ['buffer', 'util', 'events', 'path', 'url', 'assert', 'string_decoder'];
    for (const name of listed) assert.ok([...DRIVER_NODE_BUILTINS, ...plain].includes(name), `${name} is not allowed`);
    assert.ok(!text.includes('pg-native'), 'the native driver path must be left out');
  });

  test('two clean builds in differently named folders give identical bytes', async () => {
    const a = await buildOnce(0);
    const b = await buildOnce(1);
    assert.ok(a.bytes.equals(b.bytes));
    const onDisk = fs.readFileSync(path.join(distDir, 'index.mjs'));
    assert.ok(a.bytes.equals(onDisk));
  });
});

describe('statements against a real server', async () => {
  const server = await startPostgres();
  if (!server) {
    test('real server', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
    return;
  }
  let database: Awaited<ReturnType<typeof server.makeDatabase>>;
  let connection: ReturnType<typeof plainConnection>;
  before(async () => {
    database = await server.makeDatabase();
    connection = plainConnection(database);
  });
  after(async () => {
    await database.drop();
    await server.stop();
  });

  test('query one with a marker, all in order, run with a count; ping with and without a connection', async () => {
    await withTimerCheck(async () => {
      const plugin = await openPlugin();
      const one = await plugin.call('query', { connection, sql: 'SELECT ?::int AS n', params: [7], mode: 'one' });
      assert.deepEqual(one, { rows: [{ n: 7 }], row_count: 1 });
      const all = await plugin.call('query', {
        connection,
        sql: 'SELECT g AS n FROM generate_series(1, 3) g ORDER BY g',
        mode: 'all',
      });
      assert.deepEqual(all.rows, [{ n: 1 }, { n: 2 }, { n: 3 }]);
      const run = await plugin.call('query', { connection, role: 'owner', sql: 'CREATE TABLE t (a int)', mode: 'run' });
      assert.equal(run.row_count, 0);
      const ping = await plugin.call('ping', { connection });
      assert.equal(ping.ok, true);
      assert.ok(ping.latency_ms >= 0);
      assert.deepEqual(await plugin.call('ping', {}), { ok: true, latency_ms: 0 });
      const result = await plugin.close();
      assert.deepEqual(result.errors ?? [], []);
    });
  });

  test('a refused port gives unavailable (connection) and no message holds the URL or password', async () => {
    const plugin = await openPlugin();
    const bad = {
      runtime_url: 'postgresql://someone:secretword9@127.0.0.1:1/shop',
      pooled: false,
      tls_mode: 'plain-local',
    };
    const error = await rejectsWith(plugin.call('query', { connection: bad, sql: 'SELECT 1', mode: 'one' }));
    assert.equal(error.code, 'unavailable');
    assert.equal(error.details?.reason, 'connection');
    assert.ok(!JSON.stringify(error).includes('secretword9'));
    assert.ok(!JSON.stringify(error).includes('127.0.0.1:1'));
    await plugin.close();
  });

  test('an unknown role gives unavailable (auth_failed)', async () => {
    const plugin = await openPlugin();
    const wrong = { ...connection, runtime_url: connection.runtime_url.replace(/\/\/[^@]+@/, '//nobody_here@') };
    const error = await rejectsWith(plugin.call('query', { connection: wrong, sql: 'SELECT 1', mode: 'one' }));
    assert.equal(error.code, 'unavailable');
    assert.equal(error.details?.reason, 'auth_failed');
    await plugin.close();
  });
});
