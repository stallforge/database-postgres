import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { physicalTableName } from '#contracts/src/data-api/physical-name.mjs';
import { dataHarness } from './support/data.ts';
import { startPostgres } from './support/pg-server.mjs';
import { rejectsWith } from './support/plugin.ts';

const server = await startPostgres();
if (!server) test('real server', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
else {
  const stock = (extra: Record<string, unknown> = {}) => ({
    name: 'stock',
    columns: [
      { name: 'sku', type: 'text' },
      { name: 'available', type: 'integer' },
      { name: 'amount', type: 'money' },
      ...((extra.columns as unknown[]) ?? []),
    ],
    unique: [['sku'], ...((extra.unique as string[][]) ?? [])],
    indexes: [...((extra.indexes as unknown[]) ?? [])],
  });

  describe('migrate on a real server', () => {
    const owner = (h: any, sql: string, params: unknown[] = []) =>
      h.call('query', { connection: h.connection, role: 'owner', sql, params, mode: 'all' });

    test('creates the ledger and a table with every implicit column; a second call applies nothing', async () => {
      const h = await dataHarness(server);
      try {
        assert.deepEqual(await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [stock()] }), {
          applied: 1,
        });
        assert.deepEqual(await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [stock()] }), {
          applied: 0,
        });
        const columns = await owner(
          h,
          "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'p_p_one__stock' ORDER BY ordinal_position",
        );
        assert.deepEqual(
          columns.rows.map((r: any) => r.column_name),
          [
            'id',
            'tenant_id',
            'store_id',
            'version',
            'created_at',
            'updated_at',
            'deleted_at',
            'metadata',
            'sku',
            'available',
            'amount',
          ],
        );
        const ledger = await owner(h, 'SELECT plugin, table_name, physical_name FROM database_postgres_tables');
        assert.deepEqual(ledger.rows, [{ plugin: 'p-one', table_name: 'stock', physical_name: 'p_p_one__stock' }]);
        const rls = await owner(
          h,
          "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'p_p_one__stock'",
        );
        assert.deepEqual(rls.rows[0], { relrowsecurity: true, relforcerowsecurity: true });
        const policy = await owner(h, "SELECT polname FROM pg_policy WHERE polrelid = 'p_p_one__stock'::regclass");
        assert.deepEqual(policy.rows, [{ polname: 'scope_isolation' }]);
        const keys = await owner(h, "SELECT indexdef FROM pg_indexes WHERE tablename = 'p_p_one__stock'");
        for (const row of keys.rows)
          if (/UNIQUE/.test(row.indexdef) && !/_pkey/.test(row.indexdef))
            assert.match(row.indexdef, /\(tenant_id, store_id, sku\)/);
      } finally {
        await h.close();
      }
    });

    test('the ledger id has a uuidv7 default on server 18 or later and none before', async () => {
      const h = await dataHarness(server);
      try {
        await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [stock()] });
        const out = await owner(
          h,
          "SELECT column_default FROM information_schema.columns WHERE table_name = 'database_postgres_tables' AND column_name = 'id'",
        );
        if (server.major >= 18) assert.match(out.rows[0].column_default, /uuidv7/);
        else assert.equal(out.rows[0].column_default, null);
      } finally {
        await h.close();
      }
    });

    test('a new nullable column, index and unique key are added', async () => {
      const h = await dataHarness(server);
      try {
        await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [stock()] });
        const next = stock({
          columns: [{ name: 'note', type: 'text', nullable: true }],
          unique: [['sku', 'note']],
          indexes: [{ columns: ['available'] }],
        });
        assert.deepEqual(await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [next] }), {
          applied: 1,
        });
        assert.deepEqual(await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [next] }), {
          applied: 0,
        });
        const columns = await owner(
          h,
          "SELECT column_name FROM information_schema.columns WHERE table_name = 'p_p_one__stock' AND column_name = 'note'",
        );
        assert.equal(columns.rows.length, 1);
        const idx = await owner(h, "SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = 'p_p_one__stock'");
        assert.equal(idx.rows[0].n, 4); // primary key, two unique keys, one index
        const out = await h.backend.execute(h.A, 'p-one', 'insert', {
          table: 'stock',
          row: { sku: 's', available: 1, amount: '5', note: 'n' },
        });
        assert.equal(out.note, 'n');
      } finally {
        await h.close();
      }
    });

    test('a dropped column, a type change and a new required column fail bad_input with the list and change nothing', async () => {
      const h = await dataHarness(server);
      try {
        await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [stock()] });
        const dropped = {
          name: 'stock',
          columns: [
            { name: 'sku', type: 'text' },
            { name: 'available', type: 'integer' },
          ],
          unique: [['sku']],
        };
        const retyped = stock();
        retyped.columns[1] = { name: 'available', type: 'text' };
        const required = stock({ columns: [{ name: 'extra', type: 'text' }] });
        for (const [next, word] of [
          [dropped, 'dropped'],
          [retyped, 'type'],
          [required, 'nullable'],
        ] as const) {
          const error = await rejectsWith(
            h.call('migrate', {
              connection: h.connection,
              plugin: 'p-one',
              tables: [next, { name: 'other', columns: [{ name: 'a', type: 'text' }] }],
            }),
          );
          assert.equal(error.code, 'bad_input');
          assert.equal(error.details?.reason, 'unsafe_change');
          assert.ok(
            ((error.details?.problems ?? []) as string[]).some((p) => p.includes(word)),
            JSON.stringify(error.details),
          );
        }
        const tables = await owner(
          h,
          "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'p_p_one__%'",
        );
        assert.deepEqual(tables.rows, [{ table_name: 'p_p_one__stock' }]); // the second table of each failed call was not created
      } finally {
        await h.close();
      }
    });

    test('two concurrent calls both finish and leave one table', async () => {
      const h = await dataHarness(server);
      try {
        const results = await Promise.all(
          [1, 2, 3].map(() => h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [stock()] })),
        );
        assert.equal(
          results.reduce((sum: number, r: any) => sum + r.applied, 0),
          1,
        );
        const tables = await owner(
          h,
          "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = 'p_p_one__stock'",
        );
        assert.equal(tables.rows[0].n, 1);
      } finally {
        await h.close();
      }
    });

    test('names over 63 characters use the shared physical name rule', async () => {
      const h = await dataHarness(server);
      try {
        const plugin = 'a-plugin-with-a-rather-long-name';
        const table = 'a_table_with_a_rather_long_name_too';
        await h.call('migrate', {
          connection: h.connection,
          plugin,
          tables: [
            { name: table, columns: [{ name: 'a', type: 'text' }], unique: [['a']], indexes: [{ columns: ['a'] }] },
          ],
        });
        const physical = physicalTableName(plugin, table);
        assert.ok(physical.length <= 63 && physical.length > 40);
        const found = await owner(h, 'SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name = ?', [
          physical,
        ]);
        assert.equal(found.rows[0].n, 1);
        const row = await h.backend.execute(h.A, plugin, 'insert', { table, row: { a: 'x' } });
        assert.equal(row.a, 'x');
      } finally {
        await h.close();
      }
    });

    test('the runtime role reads and writes but cannot create or drop tables', async () => {
      const h = await dataHarness(server);
      try {
        await h.call('migrate', { connection: h.connection, plugin: 'p-one', tables: [stock()] });
        await h.backend.execute(h.A, 'p-one', 'insert', {
          table: 'stock',
          row: { sku: 's', available: 1, amount: '5' },
        });
        for (const sql of [
          'CREATE TABLE sneaky (a int)',
          'DROP TABLE p_p_one__stock',
          'ALTER TABLE p_p_one__stock ADD COLUMN z int',
          'TRUNCATE p_p_one__stock',
        ]) {
          const error = await rejectsWith(h.call('query', { connection: h.connection, sql, mode: 'run' }));
          assert.equal(error.code, 'forbidden', sql);
        }
      } finally {
        await h.close();
      }
    });

    test('a bad declaration, a reserved column and missing owner URL fail bad_input', async () => {
      const h = await dataHarness(server);
      try {
        const call = (extra: Record<string, unknown>, connection: unknown = h.connection) =>
          h.call('migrate', { connection, plugin: 'p-one', ...extra });
        assert.equal(
          (await rejectsWith(call({ tables: [{ name: 'Bad Name', columns: [{ name: 'a', type: 'text' }] }] }))).code,
          'bad_input',
        );
        assert.equal(
          (await rejectsWith(call({ tables: [{ name: 't', columns: [{ name: 'tenant_id', type: 'text' }] }] }))).code,
          'bad_input',
        );
        assert.equal(
          (
            await rejectsWith(
              call({ tables: [{ name: 't', columns: [{ name: 'a', type: 'json' }], indexes: [{ columns: ['a'] }] }] }),
            )
          ).code,
          'bad_input',
        );
        const noOwner = { ...h.connection, owner_url: undefined };
        delete (noOwner as any).owner_url;
        assert.equal((await rejectsWith(call({ tables: [stock()] }, noOwner))).details?.reason, 'owner_url_missing');
      } finally {
        await h.close();
      }
    });
  });
}
