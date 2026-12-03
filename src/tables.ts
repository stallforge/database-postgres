import { createHash } from 'node:crypto';
import manifestSchema from '#contracts/schemas/plugin-manifest.schema.json' with { type: 'json' };
import { physicalTableName } from '#contracts/src/data-api/physical-name.mjs';
import { bad } from './errors.ts';
import { check } from './schema.ts';

export type ColumnType = 'text' | 'integer' | 'bigint_string' | 'boolean' | 'timestamp_iso' | 'json' | 'money';
export interface ColumnDecl {
  name: string;
  type: ColumnType;
  nullable?: boolean;
  min?: number;
}
export interface TableDecl {
  name: string;
  columns: ColumnDecl[];
  unique?: string[][];
  indexes?: { name?: string; columns: string[] }[];
}
export interface Meta {
  name: string;
  physical: string;
  columns: Map<string, { type: ColumnType; nullable: boolean; min?: number }>;
  uniques: string[][];
  indexes: string[][];
  queryable: Set<string>;
  select: string;
  decl: TableDecl;
}

export const LEDGER = 'database_postgres_tables';
export const RESERVED = [
  'id',
  'tenant_id',
  'store_id',
  'version',
  'created_at',
  'updated_at',
  'deleted_at',
  'metadata',
];
export const HOST_OUT = ['id', 'version', 'created_at', 'updated_at'];
export const MAX_MINOR = 9223372036854775807n;
const IDENT = /^[a-z][a-z0-9_]{0,62}$/;

// A validated identifier in double quotes. Nothing else ever becomes part of SQL text.
export function quote(name: string): string {
  if (!IDENT.test(name)) throw bad('a name cannot be used as an identifier', { reason: 'bad_identifier' });
  return `"${name}"`;
}

export const PG_TYPE: Record<ColumnType, string> = {
  text: 'text',
  integer: 'bigint',
  bigint_string: 'bigint',
  money: 'bigint',
  boolean: 'boolean',
  timestamp_iso: 'timestamptz',
  json: 'jsonb',
};
export const cast = (type: ColumnType) => PG_TYPE[type];
export const enc = (type: ColumnType, value: unknown): unknown =>
  value === null || value === undefined ? null : type === 'json' ? JSON.stringify(value) : value;

const TIME = 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"';
export const timeText = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', '${TIME}')`;

export function decodeValue(type: ColumnType, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (type === 'integer') return Number(value);
  if (type === 'bigint_string' || type === 'money') return String(value);
  return value;
}

// A short, stable constraint or index name, never longer than 63 characters.
export function shortName(physical: string, kind: string, parts: string[]): string {
  const hash = createHash('sha256')
    .update([physical, kind, ...parts].join('\u0000'))
    .digest('hex')
    .slice(0, 10);
  return `${physical.slice(0, 40)}_${kind}_${hash}`;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((item) => b.includes(item));

export { sameSet };

export function buildMeta(plugin: string, decl: TableDecl): Meta {
  const physical = physicalTableName(plugin, decl.name) as string;
  quote(physical);
  const columns = new Map(
    decl.columns.map((c) => [
      c.name,
      {
        type: c.type,
        nullable: c.nullable === true,
        ...(c.type === 'integer' && Number.isSafeInteger(c.min) ? { min: c.min } : {}),
      },
    ]),
  );
  const uniques = (decl.unique ?? []).map((set) => [...set]);
  const indexes = [
    ...new Map((decl.indexes ?? []).map((index) => [JSON.stringify(index.columns), [...index.columns]])).values(),
  ];
  const queryable = new Set(['id']);
  for (const set of [...uniques, ...indexes]) for (const column of set) queryable.add(column);
  const select = [
    't.id',
    't.version',
    `${timeText('t.created_at')} AS created_at`,
    `${timeText('t.updated_at')} AS updated_at`,
    ...[...columns].map(([name, c]) =>
      c.type === 'timestamp_iso' ? `${timeText(`t.${quote(name)}`)} AS ${quote(name)}` : `t.${quote(name)}`,
    ),
  ].join(', ');
  return { name: decl.name, physical, columns, uniques, indexes, queryable, select, decl };
}

// Checks one declaration list the way the manifest does and returns it as plain declarations.
export function parseTables(value: unknown): TableDecl[] {
  if (!Array.isArray(value) || value.length > 50)
    throw bad('tables must be a list of at most 50 declarations', { reason: 'bad_tables' });
  const names = new Set<string>();
  value.forEach((table, t) => {
    const errors = check(manifestSchema as never, 'table', table);
    if (errors.length > 0)
      throw bad('a table declaration is not valid', { reason: 'bad_tables', table: t, errors: errors.slice(0, 10) });
    const decl = table as TableDecl;
    if (names.has(decl.name)) throw bad(`table "${decl.name}" is declared twice`, { reason: 'bad_tables' });
    names.add(decl.name);
    const types = new Map<string, string>();
    for (const column of decl.columns) {
      if (RESERVED.includes(column.name))
        throw bad(`column name "${column.name}" is reserved`, { reason: 'bad_tables', column: column.name });
      if (types.has(column.name))
        throw bad(`column "${column.name}" is declared twice`, { reason: 'bad_tables', column: column.name });
      if (column.min !== undefined) {
        if (column.type !== 'integer' || !Number.isSafeInteger(column.min))
          throw bad(`column "${column.name}" has an invalid minimum`, {
            reason: 'bad_tables',
            column: column.name,
          });
      }
      types.set(column.name, column.type);
    }
    for (const set of [...(decl.unique ?? []), ...(decl.indexes ?? []).map((index) => index.columns)])
      for (const name of set) {
        if (!types.has(name))
          throw bad(`column "${name}" is not declared in table "${decl.name}"`, { reason: 'bad_tables', column: name });
        if (types.get(name) === 'json')
          throw bad(`json column "${name}" cannot be part of a key or index`, { reason: 'bad_tables', column: name });
      }
  });
  return value as TableDecl[];
}

export interface Plan {
  statements: string[];
  changed: boolean;
}

// Column-level check constraint names must be unique per table in PostgreSQL only by table, so they are named
// from the physical table and column.
function columnDefinition(
  physical: string,
  name: string,
  column: { type: ColumnType; nullable: boolean; min?: number },
): string {
  let check = '';
  if (column.type === 'money' || column.type === 'bigint_string')
    check = ` CONSTRAINT ${quote(shortName(physical, 'nn', [name]))} CHECK (${quote(name)} >= 0)`;
  else if (column.type === 'integer') {
    const low = Number.isSafeInteger(column.min) ? column.min : -9007199254740991;
    check = ` CONSTRAINT ${quote(shortName(physical, 'safe', [name]))} CHECK (${quote(name)} BETWEEN ${low} AND 9007199254740991)`;
  }
  return `${quote(name)} ${PG_TYPE[column.type]}${column.nullable ? '' : ' NOT NULL'}${check}`;
}

const scoped = (columns: string[]) => ['tenant_id', 'store_id', ...columns].map(quote).join(', ');
const uniqueSql = (physical: string, set: string[]) =>
  `CONSTRAINT ${quote(shortName(physical, 'uq', set))} UNIQUE (${scoped(set)})`;
const indexSql = (physical: string, set: string[]) =>
  `CREATE INDEX ${quote(shortName(physical, 'ix', set))} ON ${quote(physical)} (${scoped(set)})`;

// DDL for a new table: host columns, declared columns, scope-leading keys and indexes, forced row-level security.
export function createPlan(meta: Meta, runtimeRole: string, rowLevelSecurity: boolean): Plan {
  const parts = [
    'id text PRIMARY KEY',
    'tenant_id text NOT NULL',
    'store_id text NOT NULL',
    'version bigint NOT NULL DEFAULT 1',
    'created_at timestamptz NOT NULL DEFAULT now()',
    'updated_at timestamptz NOT NULL DEFAULT now()',
    'deleted_at timestamptz',
    'metadata jsonb',
    ...[...meta.columns].map(([name, column]) => columnDefinition(meta.physical, name, column)),
    ...meta.uniques.map((set) => uniqueSql(meta.physical, set)),
  ];
  const table = quote(meta.physical);
  const statements = [
    `CREATE TABLE ${table} (${parts.join(', ')})`,
    ...meta.indexes.map((set) => indexSql(meta.physical, set)),
  ];
  if (rowLevelSecurity) {
    // Row-level security is switched on only together with its policy: a table with security on and no policy
    // refuses every row, so turning the policy off turns the whole mechanism off and the predicates remain.
    const match = `tenant_id = current_setting('app.tenant', true) AND store_id = current_setting('app.store', true)`;
    statements.push(
      `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
      `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
      `CREATE POLICY scope_isolation ON ${table} USING (${match}) WITH CHECK (${match})`,
    );
  }
  statements.push(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${quoteRole(runtimeRole)}`);
  return { statements, changed: true };
}

// Role names come from the database itself (current_user) and are quoted with doubled quotes.
export const quoteRole = (name: string) => `"${name.replace(/"/g, '""')}"`;

// Additive changes from the stored declaration to the new one; anything else is refused with the whole list.
export function alterPlan(before: Meta, after: Meta): Plan {
  const problems: string[] = [];
  const statements: string[] = [];
  for (const [name, column] of before.columns) {
    const next = after.columns.get(name);
    if (!next) problems.push(`column "${name}" would be dropped`);
    else if (next.type !== column.type)
      problems.push(`column "${name}" would change type from ${column.type} to ${next.type}`);
    else if (next.nullable !== column.nullable) problems.push(`column "${name}" would change nullability`);
    else if (next.min !== column.min) problems.push(`column "${name}" would change its minimum`);
  }
  const table = quote(after.physical);
  for (const [name, column] of after.columns) {
    if (before.columns.has(name)) continue;
    if (!column.nullable) problems.push(`new column "${name}" must be nullable on an existing table`);
    else statements.push(`ALTER TABLE ${table} ADD COLUMN ${columnDefinition(after.physical, name, column)}`);
  }
  for (const set of before.uniques)
    if (!after.uniques.some((other) => JSON.stringify(other) === JSON.stringify(set)))
      problems.push(`unique key (${set.join(', ')}) would be dropped`);
  for (const set of before.indexes)
    if (!after.indexes.some((other) => JSON.stringify(other) === JSON.stringify(set)))
      problems.push(`index (${set.join(', ')}) would be dropped`);
  for (const set of after.uniques)
    if (!before.uniques.some((other) => JSON.stringify(other) === JSON.stringify(set)))
      statements.push(`ALTER TABLE ${table} ADD ${uniqueSql(after.physical, set)}`);
  for (const set of after.indexes)
    if (!before.indexes.some((other) => JSON.stringify(other) === JSON.stringify(set)))
      statements.push(indexSql(after.physical, set));
  if (problems.length > 0)
    throw bad('the declaration changes an existing table in a way migrate does not do', {
      reason: 'unsafe_change',
      problems,
    });
  return { statements, changed: statements.length > 0 };
}
