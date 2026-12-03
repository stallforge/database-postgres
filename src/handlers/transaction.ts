import { bad } from '../errors.ts';
import { finishTx, hasTx, openTx, type TxBinding, useTx } from '../pool.ts';
import { type BeginOptions, beginSql } from '../sql.ts';
import {
  guard,
  isObject,
  parseConnection,
  parseMode,
  parseParams,
  parseRole,
  parseSql,
  parseTimeout,
  runStatement,
} from './shared.ts';

const ISOLATION = ['read_committed', 'repeatable_read', 'serializable'];

const parseTx = (value: unknown): string => {
  if (typeof value !== 'string' || value === '') throw bad('tx must be a transaction handle', { reason: 'bad_tx' });
  return value;
};

const parsePlugin = (value: unknown): string => {
  if (value === undefined || value === null || value === '') return '_';
  if (typeof value !== 'string') throw bad('plugin must be text', { reason: 'bad_plugin' });
  return value;
};

/**
 * Binding is optional. The host wraps calls with a connection descriptor and may force
 * role to owner, so connection alone must not bind — only an explicit plugin id does.
 */
function bindingOf(input: Record<string, unknown>): TxBinding | undefined {
  if (typeof input.plugin !== 'string' || input.plugin === '') return undefined;
  const connection = parseConnection(input.connection, false);
  if (!connection) return undefined;
  return { d: connection, role: parseRole(input.role), plugin: input.plugin };
}

export const begin = guard(async (input) => {
  const connection = parseConnection(input.connection);
  if (!connection) throw bad('a connection descriptor is required', { reason: 'connection_missing' });
  const options: BeginOptions = {};
  if (input.isolation !== undefined) {
    if (typeof input.isolation !== 'string' || !ISOLATION.includes(input.isolation))
      throw bad('isolation is not a known level', { reason: 'bad_isolation' });
    options.isolation = input.isolation as BeginOptions['isolation'];
  }
  options.lock_timeout_ms = parseTimeout(input.lock_timeout_ms, 'lock_timeout_ms', 0);
  options.statement_timeout_ms = parseTimeout(input.statement_timeout_ms, 'statement_timeout_ms', 0);
  if (input.scope !== undefined && input.scope !== null) {
    if (!isObject(input.scope)) throw bad('scope must be an object', { reason: 'bad_scope' });
    for (const key of ['tenant_id', 'store_id'])
      if (input.scope[key] !== null && input.scope[key] !== undefined && typeof input.scope[key] !== 'string')
        throw bad(`${key} must be text or null`, { reason: 'bad_scope' });
    options.scope = input.scope as BeginOptions['scope'];
  }
  const plugin = parsePlugin(input.plugin);
  const tx = await openTx(connection, parseRole(input.role), beginSql(options), plugin);
  return { tx };
});

export const txQuery = guard(async (input) => {
  const tx = parseTx(input.tx);
  const sql = parseSql(input.sql);
  const params = parseParams(input.params);
  const mode = parseMode(input.mode);
  const timeout = parseTimeout(input.timeout_ms);
  const client = useTx(tx, bindingOf(input));
  if (timeout === undefined) return runStatement(client, sql, params, mode);
  const before = (await client.query('SHOW statement_timeout')).rows[0].statement_timeout as string;
  await client.query(`SET LOCAL statement_timeout = ${timeout}`);
  try {
    return await runStatement(client, sql, params, mode);
  } finally {
    await client.query(`SET LOCAL statement_timeout = '${before.replace(/[^0-9a-z]/gi, '')}'`).catch(() => {});
  }
});

export const commit = guard(async (input) => {
  await finishTx(parseTx(input.tx), 'COMMIT', bindingOf(input));
  return { committed: true };
});

export const rollback = guard(async (input) => {
  const tx = parseTx(input.tx);
  if (!hasTx(tx)) return { rolled_back: false };
  await finishTx(tx, 'ROLLBACK', bindingOf(input));
  return { rolled_back: true };
});
