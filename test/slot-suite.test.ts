import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dataHarness } from './support/data.ts';
import { startPostgres } from './support/pg-server.mjs';
import { distDir, ensureBuilt } from './support/plugin.ts';

const sdk: any = await import('#sdk/slot-suites');
// The runtime URL that the shared working-database case sends.
const PLACEHOLDER = 'postgresql://app_runtime@db.invalid:5432/shop';
const server = await startPostgres();

if (!server) test('the database suite', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
else {
  test('the shared database suite passes against a real server', async () => {
    ensureBuilt();
    const h = await dataHarness(server);
    try {
      const report = await sdk.runSlotSuite('database', distDir, {
        inputDefaults: { connection: h.connection },
        scanProfile: 'database-driver',
        // The shared test_connection case names its own placeholder host, and a key a case sets is never replaced by
        // the defaults. This harness points that one handler at the real test server after each load.
        afterLoad: (loaded: any) => {
          const handlers = loaded.plugin.module.handlers;
          if (handlers.test_connection.wrapped) return;
          const inner = handlers.test_connection;
          handlers.test_connection = Object.assign(
            (input: any, ...rest: unknown[]) =>
              inner(
                input?.connection?.runtime_url === PLACEHOLDER && input.connection.tls_mode === 'verify-full'
                  ? { ...input, connection: h.connection }
                  : input,
                ...rest,
              ),
            { wrapped: true },
          );
        },
      });
      const notPassed = report.results.filter((item: any) => item.status !== 'pass');
      assert.deepEqual(notPassed, []);
      assert.ok(report.results.length > 10);
    } finally {
      await h.close();
    }
  });
}
