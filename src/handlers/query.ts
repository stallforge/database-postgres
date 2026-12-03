import { PluginError } from '../errors.ts';
import { finishTx, openTx, poolFor, useTx } from '../pool.ts';
import { beginSql } from '../sql.ts';
import {
  guard,
  parseConnection,
  parseMode,
  parseParams,
  parseRole,
  parseSql,
  parseTimeout,
  runStatement,
} from './shared.ts';

// One statement for the host. With timeout_ms it runs in its own transaction with a local statement timeout.
export const query = guard(async (input) => {
  const connection = parseConnection(input.connection);
  if (!connection) throw new PluginError('bad_input', 'a connection descriptor is required');
  const role = parseRole(input.role);
  const sql = parseSql(input.sql);
  const params = parseParams(input.params);
  const mode = parseMode(input.mode);
  const timeout = parseTimeout(input.timeout_ms);
  const plugin = typeof input.plugin === 'string' && input.plugin !== '' ? input.plugin : '_';
  if (timeout === undefined) return runStatement(poolFor(connection, role), sql, params, mode);
  const tx = await openTx(connection, role, beginSql({ statement_timeout_ms: timeout }), plugin);
  const binding = { d: connection, role, plugin };
  try {
    const answer = await runStatement(useTx(tx, binding), sql, params, mode);
    await finishTx(tx, 'COMMIT', binding);
    return answer;
  } catch (error) {
    await finishTx(tx, 'ROLLBACK', binding).catch(() => {});
    throw error;
  }
});
