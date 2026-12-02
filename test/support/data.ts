import { plainConnection } from './pg-server.mjs';
import { type Opened, openPlugin } from './plugin.ts';

export const A = { tenant: 't1', store: 's1' };
export const B = { tenant: 't1', store: 's2' };
export const toScope = (scope: { tenant: string; store: string }) => ({
  tenant_id: scope.tenant,
  store_id: scope.store,
});

// A fresh database, the built bundle, and the adapter shape the shared conformance cases expect.
export async function dataHarness(server: any, plugin?: Opened) {
  const database = await server.makeDatabase();
  const connection = plainConnection(database);
  const loaded = plugin ?? (await openPlugin());
  const call = (handler: string, input: unknown) => loaded.call(handler, input);
  const backend = {
    execute: async (scope: { tenant: string; store: string }, name: string, op: string, input: unknown) =>
      (await call('execute', { connection, scope: toScope(scope), plugin: name, operation: op, input })).result,
    rowCount: async (scope: { tenant: string; store: string }, name: string, table: string) => {
      const tx = (await call('begin', { connection, scope: toScope(scope) })).tx;
      try {
        const physical = (
          await call('tx_query', {
            tx,
            sql: 'SELECT physical_name FROM database_postgres_tables WHERE plugin = ? AND table_name = ?',
            params: [name, table],
            mode: 'one',
          })
        ).rows[0].physical_name;
        const out = await call('tx_query', { tx, sql: `SELECT count(*)::int AS n FROM "${physical}"`, mode: 'one' });
        return out.rows[0].n as number;
      } finally {
        await call('rollback', { tx });
      }
    },
  };
  return {
    backend,
    database,
    connection,
    call,
    plugin: loaded,
    A,
    B,
    nullScope: false,
    prepare: (name: string, tables: unknown[]) => call('migrate', { connection, plugin: name, tables }),
    close: async () => {
      if (!plugin) await loaded.close();
      await database.drop();
    },
  };
}
