import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dataHarness } from './support/data.ts';
import { opensslAvailable, startPostgres } from './support/pg-server.mjs';
import { startPgBouncer } from './support/pgbouncer.mjs';
import { openPlugin } from './support/plugin.ts';

const server = await startPostgres();
if (!server) test('real server', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
else {
  const checkOf = (out: any, id: string) => out.checks.find((c: any) => c.id === id);
  const tableCount = async (h: any) =>
    (
      await h.call('query', {
        connection: h.connection,
        role: 'owner',
        sql: "SELECT count(*)::int AS n FROM pg_tables WHERE tablename LIKE 'dbpg_probe%'",
        mode: 'one',
      })
    ).rows[0].n;

  describe('test_connection on a real server', () => {
    test('a good, empty database is ok and ready, with the facts filled in', async () => {
      const h = await dataHarness(server);
      try {
        const out = await h.call('test_connection', { connection: h.connection });
        assert.equal(out.ok, true, JSON.stringify(out.checks));
        assert.equal(out.ready_for_migration, true, JSON.stringify(out.checks));
        assert.equal(out.facts.server_major, server.major);
        assert.match(out.facts.server_version, /^\d+(\.\d+)?$/);
        assert.equal(out.facts.runtime_role, h.database.runtime);
        assert.equal(out.facts.pooled_detected, false);
        assert.equal(out.facts.target_empty, true);
        assert.equal(out.facts.tls_encrypted, false);
        assert.ok(out.facts.extensions.includes('plpgsql'));
        for (const id of [
          'reachable',
          'version',
          'tls',
          'runtime_role',
          'owner_role',
          'pooler',
          'pooled_lock',
          'extensions',
          'target_empty',
        ])
          assert.equal(checkOf(out, id)?.ok, true, id);
        assert.ok(!JSON.stringify(out).includes(h.connection.runtime_url));
        assert.equal(await tableCount(h), 0, 'the owner probe leaves nothing behind');
      } finally {
        await h.close();
      }
    });

    test('the target stops being empty after a migration', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-x', [{ name: 'a', columns: [{ name: 'c', type: 'text' }] }]);
        const out = await h.call('test_connection', { connection: h.connection });
        assert.equal(out.facts.target_empty, false);
        assert.equal(out.ok, true);
        assert.equal(out.ready_for_migration, false);
        assert.equal(checkOf(out, 'target_empty').ok, false);
      } finally {
        await h.close();
      }
    });

    test('runtime_role fails for a superuser, a BYPASSRLS role and a table owner', async () => {
      const h = await dataHarness(server);
      try {
        const bypass = `byp_${h.database.database}`;
        await server.admin(`CREATE ROLE "${bypass}" LOGIN BYPASSRLS`);
        await server.admin(`GRANT CONNECT ON DATABASE "${h.database.database}" TO "${bypass}"`);
        await h.call('query', {
          connection: h.connection,
          role: 'owner',
          sql: 'CREATE TABLE owned_by_owner (a int)',
          mode: 'run',
        });
        const url = (user: string) => h.connection.runtime_url.replace(h.database.runtime, user);
        const variants: [string, any][] = [
          ['is a superuser', { ...h.connection, runtime_url: h.database.adminDatabaseUrl }],
          ['bypasses row-level security', { ...h.connection, runtime_url: url(bypass) }],
          ['owns tables', { ...h.connection, runtime_url: h.connection.owner_url }],
        ];
        for (const [word, connection] of variants) {
          const out = await h.call('test_connection', { connection });
          assert.equal(checkOf(out, 'runtime_role').ok, false, word);
          assert.match(checkOf(out, 'runtime_role').message, new RegExp(word), word);
          assert.equal(out.ok, false, word);
          assert.equal(out.ready_for_migration, false, word);
        }
        await server.admin(`DROP ROLE "${bypass}"`).catch(() => {});
      } finally {
        await h.close();
      }
    });

    test('owner_role fails when the owner URL cannot create tables', async () => {
      const h = await dataHarness(server);
      try {
        const out = await h.call('test_connection', {
          connection: { ...h.connection, owner_url: h.connection.runtime_url },
        });
        assert.equal(checkOf(out, 'owner_role').ok, false);
        assert.equal(out.ok, true);
        assert.equal(out.ready_for_migration, false);
        const none = await h.call('test_connection', { connection: { ...h.connection, owner_url: undefined } });
        assert.equal(checkOf(none, 'owner_role').code, 'owner_url_missing');
      } finally {
        await h.close();
      }
    });

    test('an unreachable host gives ok false with the failing check, never an exception', async () => {
      const plugin = await openPlugin();
      try {
        const out = await plugin.call('test_connection', {
          connection: { runtime_url: 'postgresql://u@127.0.0.1:1/shop', pooled: false, tls_mode: 'plain-local' },
        });
        assert.equal(out.ok, false);
        assert.equal(out.ready_for_migration, false);
        assert.equal(out.checks[0].id, 'reachable');
        assert.equal(out.checks[0].ok, false);
        assert.equal(out.checks[0].code, 'connection');
      } finally {
        await plugin.close();
      }
    });

    test('through a transaction-mode pooler: pooled is detected, the lock holds, and a direct claim fails', async (t) => {
      const h = await dataHarness(server);
      const { hostname: host, port } = new URL(server.adminUrl);
      const pooler = await startPgBouncer({
        host,
        port,
        database: h.database.database,
        users: [h.database.runtime, h.database.owner],
      });
      if (!pooler) {
        t.skip('not run: the PgBouncer image is not present locally');
        await h.close();
        return;
      }
      try {
        const through = {
          runtime_url: await pooler.url(h.database.runtime),
          owner_url: await pooler.url(h.database.owner),
          pooled: true,
          tls_mode: 'plain-local',
        };
        const pooled = await h.call('test_connection', { connection: through });
        assert.equal(pooled.facts.pooled_detected, true, JSON.stringify(pooled.checks));
        assert.equal(checkOf(pooled, 'pooler').ok, true);
        assert.equal(checkOf(pooled, 'pooled_lock').ok, true, JSON.stringify(checkOf(pooled, 'pooled_lock')));
        assert.equal(pooled.ready_for_migration, true, JSON.stringify(pooled.checks));
        const wrong = await h.call('test_connection', { connection: { ...through, pooled: false } });
        assert.equal(checkOf(wrong, 'pooler').ok, false);
        assert.equal(checkOf(wrong, 'pooler').code, 'pooler_mismatch');
        assert.equal(wrong.ready_for_migration, false);
        const direct = await h.call('test_connection', { connection: { ...h.connection, pooled: true } });
        assert.equal(checkOf(direct, 'pooler').ok, false);
      } finally {
        pooler.stop();
        await h.close();
      }
    });
  });

  describe('test_connection over TLS', () => {
    test('a pinned CA reports encrypted and verified; a self-made CA reports the certificate code', async (t) => {
      const secure = opensslAvailable() ? await startPostgres({ tls: true }) : null;
      if (!secure) return t.skip('not run: needs Docker and openssl');
      const h = await dataHarness(secure);
      try {
        const tls = (extra: Record<string, unknown>) => ({
          runtime_url: h.connection.runtime_url.replace('@127.0.0.1', ':pw-never-checked@localhost'),
          owner_url: h.connection.owner_url.replace('@127.0.0.1', ':pw-never-checked@localhost'),
          pooled: false,
          ...extra,
        });
        const good = await h.call('test_connection', {
          connection: tls({ tls_mode: 'verify-ca-pinned', ca_pem: secure.tls?.caPem }),
        });
        assert.equal(good.ok, true, JSON.stringify(good.checks));
        assert.equal(good.facts.tls_encrypted, true);
        assert.equal(good.facts.tls_verified, true);
        const bad = await h.call('test_connection', { connection: tls({ tls_mode: 'verify-full' }) });
        assert.equal(bad.ok, false);
        assert.match(String(bad.facts.tls_error_code), /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED|DEPTH_ZERO/);
        assert.equal(bad.checks.find((c: any) => c.id === 'tls').ok, false);
        const loose = await h.call('test_connection', {
          connection: tls({ tls_mode: 'encrypted-unverified', acknowledge_unverified: true }),
        });
        assert.equal(loose.facts.tls_encrypted, true);
        assert.equal(loose.facts.tls_verified, false);
        assert.ok(!JSON.stringify([good, bad, loose]).includes('pw-never-checked'));
      } finally {
        await h.close();
        await secure.stop();
      }
    });
  });
}
