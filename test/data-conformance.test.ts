import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { dataBackendCases, TABLES } from '#contracts/src/data-api/conformance-cases.mjs';
import { createReferenceStore } from '#contracts/src/data-api/reference-store.mjs';
import { dataHarness } from './support/data.ts';
import { startPostgres } from './support/pg-server.mjs';
import { openPlugin } from './support/plugin.ts';

const majors = (process.env.PG_TEST_MAJORS ?? process.env.PG_TEST_MAJOR ?? '18').split(',').map(Number);

for (const major of majors) {
  const server = await startPostgres({ major });
  if (!server) {
    test(`postgres ${major}`, { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
    continue;
  }
  describe(`shared data backend cases on PostgreSQL ${server.major}`, async () => {
    const plugin = await openPlugin();
    for (const { id, run } of dataBackendCases as { id: string; run: (h: any) => Promise<void> }[]) {
      test(id, async () => {
        const harness = await dataHarness(server, plugin);
        try {
          await harness.prepare('shop', TABLES);
          await run(harness);
        } finally {
          await harness.close();
        }
      });
    }

    test('text ordering by byte order matches the reference store and a 64-bit value round-trips', async () => {
      const harness = await dataHarness(server, plugin);
      const reference = createReferenceStore();
      try {
        await harness.prepare('shop', TABLES);
        reference.declare('shop', TABLES);
        const scope = harness.A;
        const labels = ['b', 'B', 'a', '_x', 'Z', 'a-b', 'a b', 'é', 'A1', 'a10', 'a2', '~', ' '];
        for (const [i, label] of labels.entries()) {
          const row = {
            order_id: label,
            event_id: `e${i}`,
            status: 'created',
            amount: '9223372036854775807',
            attempts: 0,
            settled: false,
          };
          await harness.backend.execute(scope, 'shop', 'insert', { table: 'payments', row });
          reference.execute(scope, 'shop', 'insert', { table: 'payments', row });
        }
        const input = { table: 'payments', order_by: { column: 'order_id', direction: 'asc' }, limit: 200 };
        const real = await harness.backend.execute(scope, 'shop', 'list', input);
        const expected = reference.execute(scope, 'shop', 'list', input);
        assert.deepEqual(
          real.items.map((item: any) => item.order_id),
          expected.items.map((item: any) => item.order_id),
        );
        assert.equal(real.items[0].amount, '9223372036854775807');
      } finally {
        await harness.close();
      }
    });
  });
}
