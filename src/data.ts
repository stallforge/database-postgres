import { createHash } from 'node:crypto';
import type pg from 'pg';
import dataApiSchema from '#contracts/schemas/data-api.schema.json' with { type: 'json' };
import { uuidv7 } from '#contracts/src/ids.mjs';
import { doAdjust } from './adjust.ts';
import { bad, PluginError } from './errors.ts';
import { check } from './schema.ts';
import {
  type ColumnType,
  cast,
  decodeValue,
  enc,
  HOST_OUT,
  MAX_MINOR,
  type Meta,
  quote,
  RESERVED,
  sameSet,
} from './tables.ts';

export const OPERATIONS = ['get', 'list', 'insert', 'insert_if_absent', 'update', 'delete', 'batch', 'adjust'] as const;
export interface Scope {
  tenant_id: string;
  store_id: string;
}
export interface Ctx {
  plugin: string;
  scope: Scope;
  metas: Map<string, Meta>;
  client: pg.PoolClient;
}
export type Row = Record<string, unknown>;
type Input = Record<string, any>;

// ---- value checks (the same rules as the reference store) -------------------------------------------------------

function isJson(value: unknown, depth = 0): boolean {
  if (depth > 20) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)
    return Object.values(value as object).every((item) => isJson(item, depth + 1));
  return false;
}
function isIsoTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}
const WIDE = /^(0|[1-9][0-9]{0,18})$/;
const VALUE_CHECKS: Record<ColumnType, (v: unknown) => boolean> = {
  text: (v) => typeof v === 'string' && v.length <= 100000,
  integer: (v) => Number.isSafeInteger(v),
  bigint_string: (v) => typeof v === 'string' && WIDE.test(v) && BigInt(v) <= MAX_MINOR,
  money: (v) => typeof v === 'string' && WIDE.test(v) && BigInt(v) <= MAX_MINOR,
  boolean: (v) => typeof v === 'boolean',
  timestamp_iso: isIsoTimestamp,
  json: (v) => isJson(v) && JSON.stringify(v).length <= 65536,
};

export function checkValue(name: string, type: ColumnType, nullable: boolean, value: unknown) {
  if (value === null) {
    if (!nullable) throw bad(`column "${name}" is not nullable`, { reason: 'not_nullable', column: name });
    return;
  }
  if (!VALUE_CHECKS[type](value))
    throw bad(`column "${name}" must be a valid ${type}`, { reason: 'bad_value', column: name, type });
}

function checkCondition(column: string, type: ColumnType, condition: unknown) {
  if (condition === null || typeof condition !== 'object') return checkValue(column, type, true, condition);
  for (const [op, operand] of Object.entries(condition as Input)) {
    if (op === 'in') for (const item of operand as unknown[]) checkValue(column, type, true, item);
    else checkValue(column, type, op === 'eq' || op === 'ne', operand);
  }
}

const notFound = (table: string, id: string) =>
  new PluginError('not_found', `row ${id} was not found in table ${table}`, { table, id });
export const metaFor = (ctx: Ctx, name: string): Meta => {
  const meta = ctx.metas.get(name);
  if (!meta) throw bad(`table "${name}" is not declared by this plugin`, { reason: 'unknown_table', table: name });
  return meta;
};

export function checkRow(meta: Meta, row: Row, partial: boolean) {
  for (const [name, value] of Object.entries(row)) {
    if (RESERVED.includes(name))
      throw bad(`column "${name}" is reserved because the host sets it`, { reason: 'reserved_column', column: name });
    const column = meta.columns.get(name);
    if (!column)
      throw bad(`column "${name}" is not declared in table "${meta.name}"`, { reason: 'unknown_column', column: name });
    checkValue(name, column.type, column.nullable, value);
    if (
      column.type === 'integer' &&
      Number.isSafeInteger(column.min) &&
      value !== null &&
      Number.isSafeInteger(value) &&
      (value as number) < column.min!
    )
      throw bad(`column "${name}" is below its minimum`, { reason: 'out_of_range', column: name });
  }
  if (!partial)
    for (const [name, column] of meta.columns)
      if (!(name in row) && !column.nullable)
        throw bad(`column "${name}" is required`, { reason: 'missing_column', column: name });
}

function checkFields(meta: Meta, fields?: string[]) {
  for (const name of fields ?? [])
    if (!meta.columns.has(name) && !HOST_OUT.includes(name))
      throw bad(`field "${name}" is not declared in table "${meta.name}"`, { reason: 'unknown_column', column: name });
}

// ---- rows -------------------------------------------------------------------------------------------------------

export function decode(meta: Meta, raw: Row): Row {
  const row: Row = { id: raw.id, version: Number(raw.version), created_at: raw.created_at, updated_at: raw.updated_at };
  for (const [name, column] of meta.columns) row[name] = decodeValue(column.type, raw[name]);
  return row;
}
export function view(row: Row, fields?: string[]): Row {
  if (!fields) return structuredClone(row);
  const picked: Row = {};
  for (const name of ['id', ...fields]) picked[name] = structuredClone(row[name]);
  return picked;
}
const fillRow = (meta: Meta, row: Row): Row =>
  Object.fromEntries([...meta.columns.keys()].map((name) => [name, row[name] ?? null]));

export async function fetchRow(ctx: Ctx, meta: Meta, id: string, lock = false): Promise<Row | null> {
  const result = await ctx.client.query(
    `SELECT ${meta.select} FROM ${quote(meta.physical)} AS t WHERE t.id = $1 AND t.tenant_id = $2 AND t.store_id = $3${lock ? ' FOR UPDATE' : ''}`,
    [id, ctx.scope.tenant_id, ctx.scope.store_id],
  );
  return result.rows.length === 0 ? null : decode(meta, result.rows[0]);
}

async function findByKey(
  ctx: Ctx,
  meta: Meta,
  set: string[],
  values: Row,
  excludeId: string | null,
): Promise<Row | null> {
  const params: unknown[] = [ctx.scope.tenant_id, ctx.scope.store_id];
  const where = ['t.tenant_id = $1', 't.store_id = $2'];
  for (const column of set) {
    const type = meta.columns.get(column)!.type;
    params.push(enc(type, values[column]));
    where.push(`t.${quote(column)} IS NOT DISTINCT FROM $${params.length}::${cast(type)}`);
  }
  if (excludeId !== null) {
    params.push(excludeId);
    where.push(`t.id <> $${params.length}`);
  }
  const result = await ctx.client.query(
    `SELECT ${meta.select} FROM ${quote(meta.physical)} AS t WHERE ${where.join(' AND ')} LIMIT 1`,
    params,
  );
  return result.rows.length === 0 ? null : decode(meta, result.rows[0]);
}

async function assertNoConflict(ctx: Ctx, meta: Meta, row: Row, excludeId: string | null) {
  for (const set of meta.uniques) {
    if (set.some((c) => row[c] === null || row[c] === undefined)) continue;
    if ((await findByKey(ctx, meta, set, row, excludeId)) !== null)
      throw new PluginError('conflict', 'a row with the same key already exists', { table: meta.name, key: set });
  }
}

// ---- operations -------------------------------------------------------------------------------------------------

async function doInsert(ctx: Ctx, input: Input): Promise<Row> {
  const meta = metaFor(ctx, input.table);
  checkRow(meta, input.row, false);
  const filled = fillRow(meta, input.row);
  await assertNoConflict(ctx, meta, filled, null);
  const names = [...meta.columns.keys()];
  const id = uuidv7() as string;
  const params: unknown[] = [id, ctx.scope.tenant_id, ctx.scope.store_id];
  const markers = names.map((name) => {
    const type = meta.columns.get(name)!.type;
    params.push(enc(type, filled[name]));
    return `$${params.length}::${cast(type)}`;
  });
  const result = await ctx.client.query(
    `INSERT INTO ${quote(meta.physical)} AS t (id, tenant_id, store_id${names.map((n) => `, ${quote(n)}`).join('')}) VALUES ($1, $2, $3${markers.map((m) => `, ${m}`).join('')}) RETURNING ${meta.select}`,
    params,
  );
  return decode(meta, result.rows[0]);
}

async function doInsertIfAbsent(ctx: Ctx, input: Input) {
  const meta = metaFor(ctx, input.table);
  const set = meta.uniques.find((candidate) => sameSet(candidate, input.key));
  if (!set) throw bad('key is not a declared unique key', { reason: 'not_a_unique_key', key: input.key });
  checkRow(meta, input.row, false);
  for (const column of set)
    if (input.row[column] === undefined || input.row[column] === null)
      throw bad(`key column "${column}" must have a value`, { reason: 'missing_key_value', column });
  const existing = await findByKey(ctx, meta, set, fillRow(meta, input.row), null);
  if (existing !== null) return { inserted: false, row: view(existing) };
  return { inserted: true, row: view(await doInsert(ctx, input)) };
}

const versionConflict = (table: string, id: string, expected: number, actual: number) =>
  new PluginError('version_conflict', 'expected_version does not match the stored version', {
    table,
    id,
    expected,
    actual,
  });

async function doUpdate(ctx: Ctx, input: Input): Promise<Row> {
  const meta = metaFor(ctx, input.table);
  checkRow(meta, input.patch, true);
  const found = await fetchRow(ctx, meta, input.id, true);
  if (found === null) throw notFound(meta.name, input.id);
  if (found.version !== input.expected_version)
    throw versionConflict(meta.name, input.id, input.expected_version, found.version as number);
  const next = { ...found, ...input.patch };
  await assertNoConflict(ctx, meta, next, found.id as string);
  const params: unknown[] = [found.id, ctx.scope.tenant_id, ctx.scope.store_id];
  const sets = Object.keys(input.patch).map((name) => {
    const type = meta.columns.get(name)!.type;
    params.push(enc(type, input.patch[name]));
    return `${quote(name)} = $${params.length}::${cast(type)}`;
  });
  const result = await ctx.client.query(
    `UPDATE ${quote(meta.physical)} AS t SET version = version + 1, updated_at = now(), ${sets.join(', ')} WHERE id = $1 AND tenant_id = $2 AND store_id = $3 RETURNING ${meta.select}`,
    params,
  );
  return decode(meta, result.rows[0]);
}

async function doDelete(ctx: Ctx, input: Input) {
  const meta = metaFor(ctx, input.table);
  const found = await fetchRow(ctx, meta, input.id, true);
  if (found === null) throw notFound(meta.name, input.id);
  if (input.expected_version !== undefined && found.version !== input.expected_version)
    throw versionConflict(meta.name, input.id, input.expected_version, found.version as number);
  await ctx.client.query(`DELETE FROM ${quote(meta.physical)} WHERE id = $1 AND tenant_id = $2 AND store_id = $3`, [
    found.id,
    ctx.scope.tenant_id,
    ctx.scope.store_id,
  ]);
  return { deleted: true };
}

async function doGet(ctx: Ctx, input: Input) {
  const meta = metaFor(ctx, input.table);
  checkFields(meta, input.fields);
  const found = await fetchRow(ctx, meta, input.id);
  if (found === null) throw notFound(meta.name, input.id);
  return view(found, input.fields);
}

// ---- list -------------------------------------------------------------------------------------------------------

const encodeCursor = (sig: string, value: unknown, id: string) =>
  Buffer.from(JSON.stringify({ s: sig, v: value ?? null, i: id })).toString('base64url');
function decodeCursor(cursor: string, sig: string): { s: string; v: unknown; i: string } {
  let parsed: any;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new PluginError('bad_cursor', 'the cursor is not valid', {});
  }
  if (!parsed || parsed.s !== sig || typeof parsed.i !== 'string')
    throw new PluginError('bad_cursor', 'the cursor does not belong to this query', {});
  return parsed;
}

const COMPARE: Record<string, string> = { gt: '>', gte: '>=', lt: '<', lte: '<=' };
// Text compares by byte order so every PostgreSQL gives the same order as the reference store.
const ref = (column: string, type: ColumnType) => (type === 'text' ? `${column} COLLATE "C"` : column);

function conditionSql(column: string, type: ColumnType, condition: any, params: unknown[]): string {
  const marker = (value: unknown) => {
    params.push(enc(type, value));
    return `$${params.length}::${cast(type)}`;
  };
  if (condition === null || typeof condition !== 'object') return `${column} IS NOT DISTINCT FROM ${marker(condition)}`;
  const parts: string[] = [];
  for (const [op, operand] of Object.entries(condition as Input)) {
    if (op === 'eq') parts.push(`${column} IS NOT DISTINCT FROM ${marker(operand)}`);
    else if (op === 'ne') parts.push(`${column} IS DISTINCT FROM ${marker(operand)}`);
    else if (op === 'in') {
      const real = (operand as unknown[]).filter((item) => item !== null);
      const bits: string[] = [];
      if (real.length > 0) bits.push(`${column} IN (${real.map((item) => marker(item)).join(', ')})`);
      if (real.length !== (operand as unknown[]).length) bits.push(`${column} IS NULL`);
      parts.push(`(${bits.join(' OR ')})`);
    } else if (COMPARE[op]) parts.push(`${ref(column, type)} ${COMPARE[op]} ${marker(operand)}`);
    else throw bad(`the filter operator "${op}" does not exist`, { reason: 'bad_operator' });
  }
  return parts.length > 0 ? parts.join(' AND ') : 'true';
}

const orderSql = (column: string, type: ColumnType, direction: string) =>
  direction === 'desc'
    ? `(${column} IS NULL) DESC, ${ref(column, type)} DESC, t.id COLLATE "C" DESC`
    : `(${column} IS NULL) ASC, ${ref(column, type)} ASC, t.id COLLATE "C" ASC`;

function afterSql(
  column: string,
  type: ColumnType,
  direction: string,
  marker: { v: unknown; i: string },
  params: unknown[],
): string {
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const value = marker.v === undefined ? null : marker.v;
  const id = (op: string) => `t.id COLLATE "C" ${op} ${push(marker.i)}`;
  const typed = () => `${push(enc(type, value))}::${cast(type)}`;
  if (direction !== 'desc') {
    if (value === null) return `(${column} IS NULL AND ${id('>')})`;
    return `(${ref(column, type)} > ${typed()} OR ${column} IS NULL OR (${column} = ${typed()} AND ${id('>')}))`;
  }
  if (value === null) return `(${column} IS NOT NULL OR (${column} IS NULL AND ${id('<')}))`;
  return `(${ref(column, type)} < ${typed()} OR (${column} = ${typed()} AND ${id('<')}))`;
}

async function doList(ctx: Ctx, input: Input) {
  const meta = metaFor(ctx, input.table);
  checkFields(meta, input.fields);
  const typeOf = (column: string): ColumnType => (column === 'id' ? 'text' : meta.columns.get(column)!.type);
  const known = (column: string) => column === 'id' || meta.columns.has(column);
  const where = input.where ?? {};
  const params: unknown[] = [ctx.scope.tenant_id, ctx.scope.store_id];
  const clauses = ['t.tenant_id = $1', 't.store_id = $2'];
  for (const [column, condition] of Object.entries(where)) {
    if (!known(column))
      throw bad(`column "${column}" is not declared in table "${meta.name}"`, { reason: 'unknown_column', column });
    if (!meta.queryable.has(column))
      throw new PluginError('filter_not_allowed', `column "${column}" has no declared index`, {
        table: meta.name,
        column,
      });
    if (typeOf(column) === 'json')
      throw bad(`column "${column}" holds json and cannot be filtered`, { reason: 'json_not_comparable', column });
    checkCondition(column, typeOf(column), condition);
    clauses.push(conditionSql(`t.${quote(column)}`, typeOf(column), condition, params));
  }
  const sort = input.order_by ?? { column: 'id', direction: 'asc' };
  if (!known(sort.column))
    throw bad(`column "${sort.column}" is not declared in table "${meta.name}"`, {
      reason: 'unknown_column',
      column: sort.column,
    });
  if (!meta.queryable.has(sort.column))
    throw new PluginError('sort_not_allowed', `column "${sort.column}" has no declared index`, {
      table: meta.name,
      column: sort.column,
    });
  const sortType = typeOf(sort.column);
  if (sortType === 'json')
    throw bad(`column "${sort.column}" holds json and cannot be sorted`, {
      reason: 'json_not_comparable',
      column: sort.column,
    });
  const signature = createHash('sha256')
    .update(JSON.stringify([meta.name, where, input.order_by ?? null]))
    .digest('hex')
    .slice(0, 16);
  const sortColumn = `t.${quote(sort.column)}`;
  if (input.cursor !== undefined && input.cursor !== null) {
    const at = decodeCursor(input.cursor, signature);
    try {
      checkValue(sort.column, sortType, true, at.v);
    } catch {
      throw new PluginError('bad_cursor', 'the cursor does not belong to this query', {});
    }
    clauses.push(afterSql(sortColumn, sortType, sort.direction, at, params));
  }
  const limit = input.limit ?? 50;
  params.push(limit + 1);
  const result = await ctx.client.query(
    `SELECT ${meta.select} FROM ${quote(meta.physical)} AS t WHERE ${clauses.join(' AND ')} ORDER BY ${orderSql(sortColumn, sortType, sort.direction)} LIMIT $${params.length}`,
    params,
  );
  const page = result.rows.slice(0, limit).map((raw) => decode(meta, raw));
  const last = page[page.length - 1];
  return {
    items: page.map((row) => view(row, input.fields)),
    next_cursor: result.rows.length > limit ? encodeCursor(signature, last[sort.column], last.id as string) : null,
  };
}

// ---- batch ------------------------------------------------------------------------------------------------------

async function checkPreconditions(ctx: Ctx, list: Input[]) {
  for (const [index, condition] of list.entries()) {
    const meta = metaFor(ctx, condition.table);
    let holds: boolean;
    if (condition.kind === 'row_exists') holds = (await fetchRow(ctx, meta, condition.id)) !== null;
    else if (condition.kind === 'version_is')
      holds = (await fetchRow(ctx, meta, condition.id))?.version === condition.version;
    else {
      const columns = Object.keys(condition.key);
      const set = meta.uniques.find((candidate) => sameSet(candidate, columns));
      if (!set) throw bad('key is not a declared unique key', { reason: 'not_a_unique_key', key: columns });
      for (const column of columns) checkValue(column, meta.columns.get(column)!.type, false, condition.key[column]);
      holds = (await findByKey(ctx, meta, set, condition.key, null)) === null;
    }
    if (!holds)
      throw new PluginError('precondition_failed', `precondition ${index} (${condition.kind}) did not hold`, {
        index,
        kind: condition.kind,
        table: condition.table,
      });
  }
}

// Rows an operation will change are locked in one sorted order first, so two batches that touch the same rows in
// different orders wait for each other instead of deadlocking.
async function lockTargets(ctx: Ctx, operations: Input[]) {
  const byTable = new Map<string, Set<string>>();
  for (const operation of operations) {
    if (!['update', 'delete', 'adjust'].includes(operation.op) || !ctx.metas.has(operation.table)) continue;
    if (!byTable.has(operation.table)) byTable.set(operation.table, new Set());
    byTable.get(operation.table)!.add(operation.id);
  }
  for (const table of [...byTable.keys()].sort()) {
    const meta = ctx.metas.get(table)!;
    await ctx.client.query(
      `SELECT 1 FROM ${quote(meta.physical)} WHERE id = ANY($1::text[]) AND tenant_id = $2 AND store_id = $3 ORDER BY id COLLATE "C" FOR UPDATE`,
      [[...byTable.get(table)!].sort(), ctx.scope.tenant_id, ctx.scope.store_id],
    );
  }
}

async function applyOne(ctx: Ctx, operation: Input) {
  switch (operation.op) {
    case 'insert':
      return view(await doInsert(ctx, operation));
    case 'insert_if_absent':
      return doInsertIfAbsent(ctx, operation);
    case 'update':
      return view(await doUpdate(ctx, operation));
    case 'adjust':
      return view(await doAdjust(ctx, operation));
    default:
      return doDelete(ctx, operation);
  }
}

async function doBatch(ctx: Ctx, input: Input) {
  if (input.preconditions) await checkPreconditions(ctx, input.preconditions);
  await lockTargets(ctx, input.operations);
  const results: unknown[] = [];
  for (const [index, operation] of input.operations.entries()) {
    try {
      results.push(await applyOne(ctx, operation));
    } catch (error) {
      const mapped = mapOperationError(error);
      throw new PluginError(mapped.code, mapped.message, { ...mapped.details, batch_index: index });
    }
  }
  return { results };
}

import { mapError } from './errors.ts';

const mapOperationError = (error: unknown) => mapError(error);

// ---- entry ------------------------------------------------------------------------------------------------------

export function validateInput(op: string, input: unknown) {
  if (!(OPERATIONS as readonly string[]).includes(op))
    throw new PluginError('unknown_method', `data operation "${op}" does not exist`, {});
  const errors = check(dataApiSchema as never, `${op}_input`, input);
  if (errors.length > 0)
    throw bad('input does not match the data API shape', { reason: 'schema', errors: errors.slice(0, 10) });
}

export async function runOperation(ctx: Ctx, op: string, input: Input): Promise<unknown> {
  switch (op) {
    case 'get':
      return doGet(ctx, input);
    case 'list':
      return doList(ctx, input);
    case 'insert':
      return view(await doInsert(ctx, input));
    case 'insert_if_absent':
      return doInsertIfAbsent(ctx, input);
    case 'update':
      return view(await doUpdate(ctx, input));
    case 'delete':
      return doDelete(ctx, input);
    case 'adjust':
      return view(await doAdjust(ctx, input));
    default:
      return doBatch(ctx, input);
  }
}
export type { Ctx as DataContext };
export { notFound, versionConflict };
