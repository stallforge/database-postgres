import { type Ctx, checkRow, checkValue, decode, metaFor, notFound, type Row } from './data.ts';
import { bad, PluginError } from './errors.ts';
import { type ColumnType, cast, enc, quote } from './tables.ts';

type Input = Record<string, any>;
const ADDABLE = new Set<ColumnType>(['integer', 'bigint_string', 'money']);
const COMPARE: Record<string, string> = { gt: '>', gte: '>=', lt: '<', lte: '<=' };
const DECIMAL_DELTA = /^-?(0|[1-9][0-9]{0,18})$/;

const goodDelta = (type: ColumnType, value: unknown) =>
  type === 'integer'
    ? Number.isSafeInteger(value)
    : Number.isSafeInteger(value) || (typeof value === 'string' && DECIMAL_DELTA.test(value));

// One guard as a SQL condition with its value bound. A null value is allowed only for eq and ne, and compares as
// null-safe equality, so a null column behaves like the reference store (null differs from every value).
function guardSql(column: string, type: ColumnType, op: string, value: unknown, params: unknown[]): string {
  params.push(enc(type, value));
  const marker = `$${params.length}::${cast(type)}`;
  if (op === 'eq') return `${column} IS NOT DISTINCT FROM ${marker}`;
  if (op === 'ne') return `${column} IS DISTINCT FROM ${marker}`;
  return `${type === 'text' ? `${column} COLLATE "C"` : column} ${COMPARE[op]} ${marker}`;
}

// A guarded, atomic change in one statement. When it changes nothing, a locked probe explains why, then the same
// UPDATE runs once more under the lock so a lost race is not answered as a retryable conflict.
export async function doAdjust(ctx: Ctx, input: Input): Promise<Row> {
  const meta = metaFor(ctx, input.table);
  const add: Record<string, unknown> = input.add ?? {};
  const set: Record<string, unknown> = input.set ?? {};
  for (const name of Object.keys(add)) {
    const column = meta.columns.get(name);
    if (!column)
      throw bad(`column "${name}" is not declared in table "${meta.name}"`, { reason: 'unknown_column', column: name });
    if (!ADDABLE.has(column.type))
      throw bad(`column "${name}" cannot be added to`, { reason: 'not_numeric', column: name });
    if (name in set) throw bad(`column "${name}" is in both add and set`, { reason: 'add_and_set', column: name });
    if (!goodDelta(column.type, add[name]))
      throw bad(`column "${name}" takes an integer delta`, { reason: 'bad_delta', column: name });
  }
  checkRow(meta, set, true);
  const guards: { field: string; op: string; value: unknown }[] = input.require ?? [];
  for (const guard of guards) {
    const column = meta.columns.get(guard.field);
    if (!column || column.type === 'json')
      throw bad(`guard column "${guard.field}" is not comparable`, { reason: 'unknown_column', column: guard.field });
    checkValue(guard.field, column.type, guard.op === 'eq' || guard.op === 'ne', guard.value);
  }
  const table = quote(meta.physical);
  const addNames = Object.keys(add);

  const params: unknown[] = [input.id, ctx.scope.tenant_id, ctx.scope.store_id];
  const sets = ['version = version + 1', 'updated_at = now()'];
  /** @type {Map<string, number>} */
  const deltaParam = new Map();
  for (const name of addNames) {
    params.push(String(add[name]));
    deltaParam.set(name, params.length);
    sets.push(`${quote(name)} = ${quote(name)} + $${params.length}::bigint`);
  }
  for (const [name, value] of Object.entries(set)) {
    const type = meta.columns.get(name)!.type;
    params.push(enc(type, value));
    sets.push(`${quote(name)} = $${params.length}::${cast(type)}`);
  }
  const where = ['id = $1', 'tenant_id = $2', 'store_id = $3', ...addNames.map((name) => `${quote(name)} IS NOT NULL`)];
  for (const guard of guards)
    where.push(guardSql(quote(guard.field), meta.columns.get(guard.field)!.type, guard.op, guard.value, params));
  for (const name of addNames) {
    const column = meta.columns.get(name)!;
    if (Number.isSafeInteger(column.min))
      where.push(`(${quote(name)} + $${deltaParam.get(name)}::bigint) >= ${column.min}`);
  }
  const updateSql = `UPDATE ${table} AS t SET ${sets.join(', ')} WHERE ${where.join(' AND ')} RETURNING ${meta.select}`;
  const updated = await ctx.client.query(updateSql, params);
  if (updated.rows.length > 0) return decode(meta, updated.rows[0]);

  const probeParams: unknown[] = [input.id, ctx.scope.tenant_id, ctx.scope.store_id];
  const probeColumns = [
    ...guards.map(
      (guard, index) =>
        `COALESCE((${guardSql(quote(guard.field), meta.columns.get(guard.field)!.type, guard.op, guard.value, probeParams)}), false) AS g${index}`,
    ),
    ...addNames.map((name, index) => `(${quote(name)} IS NULL) AS a${index}`),
    ...addNames.map((name, index) => {
      const column = meta.columns.get(name)!;
      if (!Number.isSafeInteger(column.min)) return `true AS m${index}`;
      probeParams.push(String(add[name]));
      return `((${quote(name)} + $${probeParams.length}::bigint) >= ${column.min}) AS m${index}`;
    }),
    'true AS present',
  ];
  const probe = await ctx.client.query(
    `SELECT ${probeColumns.join(', ')} FROM ${table} WHERE id = $1 AND tenant_id = $2 AND store_id = $3 FOR UPDATE`,
    probeParams,
  );
  if (probe.rows.length === 0) throw notFound(meta.name, input.id);
  const row = probe.rows[0];
  for (const [index, guard] of guards.entries())
    if (row[`g${index}`] === false)
      throw new PluginError('precondition_failed', `guard ${index} on "${guard.field}" did not hold`, {
        index,
        field: guard.field,
        table: meta.name,
        id: input.id,
      });
  for (const [index, name] of addNames.entries())
    if (row[`a${index}`] === true)
      throw bad(`column "${name}" is null and cannot be adjusted`, { reason: 'null_column', column: name });
  for (const [index, name] of addNames.entries())
    if (row[`m${index}`] === false)
      throw new PluginError('precondition_failed', `adjusting "${name}" would go below its minimum`, {
        reason: 'below_min',
        field: name,
        table: meta.name,
        id: input.id,
      });
  const again = await ctx.client.query(updateSql, params);
  if (again.rows.length > 0) return decode(meta, again.rows[0]);
  throw new PluginError('internal_error', 'the change could not be applied', { table: meta.name, id: input.id });
}
