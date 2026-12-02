import { type Ctx, OPERATIONS, runOperation, validateInput } from '../data.ts';
import { bad, PluginError } from '../errors.ts';
import { connectionKey, inTx, loadMetas } from '../pool.ts';
import { beginSql } from '../sql.ts';
import { guard, isObject, parseConnection } from './shared.ts';

const PLUGIN = /^[A-Za-z0-9_-]{1,64}$/;
const SCOPE_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

// One data operation inside the scope the host chose: one transaction, the scope set in its first round trip.
export const execute = guard(async (input) => {
  const connection = parseConnection(input.connection);
  if (!connection) throw bad('a connection descriptor is required', { reason: 'connection_missing' });
  if (!isObject(input.scope)) throw bad('scope must be an object', { reason: 'bad_scope' });
  const { tenant_id: tenant, store_id: store } = input.scope as Record<string, unknown>;
  if (typeof tenant !== 'string' || typeof store !== 'string' || !SCOPE_ID.test(tenant) || !SCOPE_ID.test(store))
    throw bad('the scope needs a tenant id and a store id', { reason: 'bad_scope' });
  if (typeof input.plugin !== 'string' || !PLUGIN.test(input.plugin))
    throw bad('plugin must be an id', { reason: 'bad_plugin' });
  if (typeof input.operation !== 'string') throw bad('operation must be text', { reason: 'bad_operation' });
  const op = input.operation;
  validateInput(op, input.input);
  const key = connectionKey(connection, 'runtime');
  const plugin = input.plugin;
  return {
    result: await inTx(
      connection,
      'runtime',
      beginSql({ scope: { tenant_id: tenant, store_id: store } }),
      async (client) => {
        const metas = await loadMetas(client, key, plugin);
        const ctx: Ctx = { plugin, scope: { tenant_id: tenant, store_id: store }, metas, client };
        return runOperation(ctx, op, input.input as Record<string, unknown>);
      },
    ),
  };
});
export { OPERATIONS, PluginError };
