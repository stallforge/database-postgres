import { createHash } from 'node:crypto';
import { uuidv7 } from '#contracts/src/ids.mjs';
import { bad } from '../errors.ts';
import { forgetMetas, inTx, poolFor } from '../pool.ts';
import { beginSql } from '../sql.ts';
import { alterPlan, buildMeta, createPlan, LEDGER, parseTables, type TableDecl } from '../tables.ts';
import { guard, parseConnection, parseTimeout } from './shared.ts';

const PLUGIN = /^[A-Za-z0-9_-]{1,64}$/;

// Every migration holds one advisory transaction lock, so two callers (and the ledger creation) never interleave.
const LOCK_KEY = BigInt.asIntN(
  64,
  BigInt(`0x${createHash('sha256').update('database-postgres:migrate').digest('hex').slice(0, 16)}`),
);

const ledgerSql = (modern: boolean) => `CREATE TABLE IF NOT EXISTS ${LEDGER} (
  id uuid PRIMARY KEY${modern ? ' DEFAULT uuidv7()' : ''},
  plugin text NOT NULL,
  table_name text NOT NULL,
  physical_name text NOT NULL,
  declaration jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plugin, table_name),
  UNIQUE (physical_name))`;

// Creates or extends the declared tables of one plugin in one transaction as the owner role; answers how many
// tables needed work. Nothing is dropped or rewritten.
export const migrate = guard(async (input) => {
  const connection = parseConnection(input.connection);
  if (!connection) throw bad('a connection descriptor is required', { reason: 'connection_missing' });
  if (typeof input.plugin !== 'string' || !PLUGIN.test(input.plugin))
    throw bad('plugin must be an id', { reason: 'bad_plugin' });
  const plugin = input.plugin;
  const tables = parseTables(input.tables);
  if (input.row_level_security !== undefined && typeof input.row_level_security !== 'boolean')
    throw bad('row_level_security must be true or false', { reason: 'bad_row_level_security' });
  const rls = input.row_level_security !== false;
  const lock = parseTimeout(input.lock_timeout_ms, 'lock_timeout_ms', 0);
  const statement = parseTimeout(input.statement_timeout_ms, 'statement_timeout_ms', 0);
  const metas = tables.map((decl) => buildMeta(plugin, decl));
  const runtimeRole = (await poolFor(connection, 'runtime').query('SELECT current_user AS name')).rows[0]
    .name as string;

  const applied = await inTx(
    connection,
    'owner',
    beginSql({ lock_timeout_ms: lock, statement_timeout_ms: statement }),
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [LOCK_KEY.toString()]);
      const modern = Number((await client.query('SHOW server_version_num')).rows[0].server_version_num) >= 180000;
      await client.query(ledgerSql(modern));
      await client.query(`GRANT SELECT ON ${LEDGER} TO "${runtimeRole.replace(/"/g, '""')}"`);
      const stored = new Map<string, TableDecl>();
      for (const row of (
        await client.query(`SELECT table_name, declaration FROM ${LEDGER} WHERE plugin = $1`, [plugin])
      ).rows)
        stored.set(row.table_name, row.declaration);
      let count = 0;
      for (const meta of metas) {
        const before = stored.get(meta.name);
        if (before === undefined) {
          for (const statement of createPlan(meta, runtimeRole, rls).statements) await client.query(statement);
          await client.query(
            `INSERT INTO ${LEDGER} (id, plugin, table_name, physical_name, declaration) VALUES ($1::uuid, $2, $3, $4, $5::jsonb)`,
            [uuidv7(), plugin, meta.name, meta.physical, JSON.stringify(meta.decl)],
          );
          count += 1;
        } else {
          const plan = alterPlan(buildMeta(plugin, before), meta);
          if (plan.changed) {
            for (const statement of plan.statements) await client.query(statement);
            await client.query(
              `UPDATE ${LEDGER} SET declaration = $1::jsonb, updated_at = now() WHERE plugin = $2 AND table_name = $3`,
              [JSON.stringify(meta.decl), plugin, meta.name],
            );
            count += 1;
          }
        }
      }
      return count;
    },
  );
  forgetMetas();
  return { applied };
});
