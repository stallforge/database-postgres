import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dataHarness } from './support/data.ts';
import { startPostgres } from './support/pg-server.mjs';
import { rejectsWith } from './support/plugin.ts';

const server = await startPostgres();
if (!server) test('real server', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
else {
  const tables = [
    {
      name: 'stock',
      columns: [
        { name: 'sku', type: 'text' },
        { name: 'available', type: 'integer' },
        { name: 'amount', type: 'money' },
        { name: 'held', type: 'integer', nullable: true },
        { name: 'note', type: 'text', nullable: true },
      ],
      unique: [['sku']],
    },
  ];

  describe('adjust on a real server', () => {
    const seed = async (h: any, available = 20, sku = 's1') =>
      h.backend.execute(h.A, 'p-stock', 'insert', { table: 'stock', row: { sku, available, amount: '100' } });
    const adjust = (h: any, input: Record<string, unknown>) =>
      h.backend.execute(h.A, 'p-stock', 'adjust', { table: 'stock', ...input });

    test('a guard that holds changes the row in one step; one that fails leaves it alone', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-stock', tables);
        const row = await seed(h);
        const done = await adjust(h, {
          id: row.id,
          require: [{ field: 'available', op: 'gte', value: 5 }],
          add: { available: -5, amount: '7' },
          set: { note: 'x' },
        });
        assert.equal(done.available, 15);
        assert.equal(done.amount, '107');
        assert.equal(done.note, 'x');
        assert.equal(done.version, 2);
        const error = await rejectsWith(
          adjust(h, {
            id: row.id,
            require: [
              { field: 'sku', op: 'eq', value: 's1' },
              { field: 'available', op: 'gt', value: 99 },
            ],
            add: { available: -1 },
          }),
        );
        assert.equal(error.code, 'precondition_failed');
        assert.equal(error.details?.index, 1);
        assert.equal(error.details?.field, 'available');
        const back = await h.backend.execute(h.A, 'p-stock', 'get', { table: 'stock', id: row.id });
        assert.equal(back.available, 15);
        assert.equal(back.version, 2);
      } finally {
        await h.close();
      }
    });

    test('guards on null columns follow the reference: eq null, ne value, comparison on null fails', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-stock', tables);
        const row = await seed(h);
        await adjust(h, { id: row.id, require: [{ field: 'held', op: 'eq', value: null }], add: { available: 1 } });
        await adjust(h, { id: row.id, require: [{ field: 'held', op: 'ne', value: 3 }], add: { available: 1 } });
        for (const op of ['gt', 'lte'])
          assert.equal(
            (
              await rejectsWith(
                adjust(h, { id: row.id, require: [{ field: 'held', op, value: 1 }], add: { available: 1 } }),
              )
            ).code,
            'precondition_failed',
          );
        const nullAdd = await rejectsWith(adjust(h, { id: row.id, add: { held: 1 } }));
        assert.equal(nullAdd.code, 'bad_input');
        assert.equal(nullAdd.details?.reason, 'null_column');
      } finally {
        await h.close();
      }
    });

    test('50 parallel adjusts with guard available >= 1 from 20 succeed exactly 20 times and end at 0', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-stock', tables);
        const row = await seed(h, 20);
        const results = await Promise.allSettled(
          Array.from({ length: 50 }, () =>
            adjust(h, { id: row.id, require: [{ field: 'available', op: 'gte', value: 1 }], add: { available: -1 } }),
          ),
        );
        const ok = results.filter((r) => r.status === 'fulfilled');
        const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
        assert.equal(ok.length, 20);
        assert.equal(failed.length, 30);
        for (const f of failed) assert.equal(f.reason.code, 'precondition_failed', JSON.stringify(f.reason));
        const back = await h.backend.execute(h.A, 'p-stock', 'get', { table: 'stock', id: row.id });
        assert.equal(back.available, 0);
        assert.equal(back.version, 21);
      } finally {
        await h.close();
      }
    });

    test('batches adjusting the same rows in opposite orders never deadlock', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-stock', tables);
        const a = await seed(h, 1000, 'a');
        const b = await seed(h, 1000, 'b');
        const batch = (ids: string[]) =>
          h.backend.execute(h.A, 'p-stock', 'batch', {
            operations: ids.map((id) => ({ op: 'adjust', table: 'stock', id, add: { available: -1 } })),
          });
        const jobs: Promise<unknown>[] = [];
        for (let i = 0; i < 25; i += 1) jobs.push(batch([a.id, b.id]), batch([b.id, a.id]));
        const results = await Promise.allSettled(jobs);
        assert.deepEqual(
          results.filter((r) => r.status === 'rejected'),
          [],
        );
        assert.equal((await h.backend.execute(h.A, 'p-stock', 'get', { table: 'stock', id: a.id })).available, 950);
        assert.equal((await h.backend.execute(h.A, 'p-stock', 'get', { table: 'stock', id: b.id })).available, 950);
      } finally {
        await h.close();
      }
    });

    test('a missing id is not_found; overflow and a negative money result are bad_input out_of_range', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-stock', tables);
        const row = await seed(h);
        assert.equal((await rejectsWith(adjust(h, { id: 'nope', add: { available: 1 } }))).code, 'not_found');
        for (const input of [
          { add: { amount: '9223372036854775807' } },
          { add: { amount: '-101' } },
          { add: { available: Number.MAX_SAFE_INTEGER } },
        ]) {
          const error = await rejectsWith(adjust(h, { id: row.id, ...input }));
          assert.equal(error.code, 'bad_input', JSON.stringify(input));
          assert.equal(error.details?.reason, 'out_of_range', JSON.stringify(error));
        }
        const back = await h.backend.execute(h.A, 'p-stock', 'get', { table: 'stock', id: row.id });
        assert.equal(back.amount, '100');
        assert.equal(back.version, 1);
      } finally {
        await h.close();
      }
    });

    test('adjust inside a batch rolls the batch back on a later failure and reports batch_index', async () => {
      const h = await dataHarness(server);
      try {
        await h.prepare('p-stock', tables);
        const row = await seed(h);
        const error = await rejectsWith(
          h.backend.execute(h.A, 'p-stock', 'batch', {
            operations: [
              { op: 'adjust', table: 'stock', id: row.id, add: { available: -5 } },
              {
                op: 'adjust',
                table: 'stock',
                id: row.id,
                require: [{ field: 'available', op: 'gte', value: 100 }],
                add: { available: -1 },
              },
            ],
          }),
        );
        assert.equal(error.code, 'precondition_failed');
        assert.equal(error.details?.batch_index, 1);
        assert.equal((await h.backend.execute(h.A, 'p-stock', 'get', { table: 'stock', id: row.id })).available, 20);
      } finally {
        await h.close();
      }
    });
  });
}
