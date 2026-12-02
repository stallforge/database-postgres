import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dataHarness, toScope } from './support/data.ts';
import { startPostgres } from './support/pg-server.mjs';
import { rejectsWith } from './support/plugin.ts';

const server = await startPostgres();
if (!server) test('real server', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
else {
  const tables = [{ name: 'note', columns: [{ name: 'body', type: 'text' }], indexes: [{ columns: ['body'] }] }];
  const scopes = [
    { tenant: 't1', store: 's1' },
    { tenant: 't1', store: 's2' },
    { tenant: 't2', store: 's1' },
    { tenant: 't2', store: 's2' },
  ];

  describe('scope isolation on a real server', () => {
    const fill = async (h: any) => {
      for (const scope of scopes)
        for (const n of [1, 2])
          await h.backend.execute(scope, 'p-notes', 'insert', {
            table: 'note',
            row: { body: `${scope.tenant}/${scope.store}/${n}` },
          });
    };
    const rawCount = async (h: any, role: 'runtime' | 'owner', scope?: { tenant: string; store: string }) => {
      const tx = (await h.call('begin', { connection: h.connection, role, scope: scope ? toScope(scope) : undefined }))
        .tx;
      try {
        return (await h.call('tx_query', { tx, sql: 'SELECT count(*)::int AS n FROM p_p_notes__note', mode: 'one' }))
          .rows[0].n as number;
      } finally {
        await h.call('rollback', { tx });
      }
    };

    test('each scope sees only its own rows through execute', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-notes', tables);
        await fill(h);
        for (const scope of scopes) {
          assert.equal(await h.backend.rowCount(scope, 'p-notes', 'note'), 2);
          const list = await h.backend.execute(scope, 'p-notes', 'list', { table: 'note' });
          assert.deepEqual(
            list.items.map((item: any) => item.body).sort(),
            [1, 2].map((n) => `${scope.tenant}/${scope.store}/${n}`),
          );
        }
        const [other] = (await h.backend.execute(scopes[0], 'p-notes', 'list', { table: 'note' })).items;
        const stolen = await rejectsWith(
          h.backend.execute(scopes[3], 'p-notes', 'get', { table: 'note', id: other.id }),
        );
        assert.equal(stolen.code, 'not_found');
        const hijack = await rejectsWith(
          h.backend.execute(scopes[3], 'p-notes', 'update', {
            table: 'note',
            id: other.id,
            patch: { body: 'x' },
            expected_version: 1,
          }),
        );
        assert.equal(hijack.code, 'not_found');
      } finally {
        await h.close();
      }
    });

    test('with the policy on a raw session sees nothing without a scope or with a wrong one; the owner role is bound too', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-notes', tables);
        await fill(h);
        assert.equal(await rawCount(h, 'runtime'), 0);
        assert.equal(await rawCount(h, 'runtime', { tenant: 'nope', store: 's1' }), 0);
        assert.equal(await rawCount(h, 'runtime', scopes[0]), 2);
        assert.equal(await rawCount(h, 'owner'), 0);
        assert.equal(await rawCount(h, 'owner', scopes[1]), 2);
      } finally {
        await h.close();
      }
    });

    test('with row_level_security false the policy is absent and the predicates still isolate scopes', async () => {
      const h = await dataHarness(server);
      try {
        await h.call('migrate', { connection: h.connection, plugin: 'p-notes', tables, row_level_security: false });
        const policies = await h.call('query', {
          connection: h.connection,
          role: 'owner',
          sql: "SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'p_p_notes__note'::regclass",
          mode: 'one',
        });
        assert.equal(policies.rows[0].n, 0);
        await fill(h);
        assert.equal(await rawCount(h, 'runtime'), 8);
        for (const scope of scopes)
          assert.equal((await h.backend.execute(scope, 'p-notes', 'list', { table: 'note' })).items.length, 2);
        const list = await h.backend.execute(scopes[2], 'p-notes', 'list', { table: 'note' });
        assert.equal(list.items.length, 2);
        assert.ok(list.items.every((item: any) => item.body.startsWith('t2/s1')));
      } finally {
        await h.close();
      }
    });

    test('a null or missing tenant or store fails bad_input', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-notes', tables);
        for (const scope of [
          { tenant_id: null, store_id: 's1' },
          { tenant_id: 't1', store_id: null },
          { tenant_id: 't1' },
          { tenant_id: '', store_id: 's' },
          null,
        ]) {
          const error = await rejectsWith(
            h.call('execute', {
              connection: h.connection,
              scope,
              plugin: 'p-notes',
              operation: 'list',
              input: { table: 'note' },
            }),
          );
          assert.equal(error.code, 'bad_input');
        }
      } finally {
        await h.close();
      }
    });
  });
}
