import type pg from 'pg';
import { bad, mapError, PluginError } from '../errors.ts';
import { translate } from '../sql.ts';
import { type Descriptor, secretsOf } from '../tls.ts';
import { toParam } from '../values.ts';

export const MAX_ROWS = 1000;
export type Input = Record<string, unknown>;
export type Handler = (input: Input, ctx?: unknown) => Promise<unknown>;

const MODES = ['one', 'all', 'run'] as const;
export type Mode = (typeof MODES)[number];
const TLS_MODES = ['verify-full', 'verify-ca-pinned', 'encrypted-unverified', 'plain-local'];

export const isObject = (value: unknown): value is Input =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// The connection descriptor, checked by hand (the bundle may not compile validators at run time).
export function parseConnection(value: unknown, required = true): Descriptor | undefined {
  if (value === undefined || value === null) {
    if (required) throw bad('a connection descriptor is required', { reason: 'connection_missing' });
    return undefined;
  }
  if (!isObject(value)) throw bad('the connection must be an object', { reason: 'bad_connection' });
  const allowed = new Set([
    'runtime_url',
    'owner_url',
    'pooled',
    'tls_mode',
    'ca_pem',
    'acknowledge_unverified',
    'local',
  ]);
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw bad(`the connection has an unknown field ${key}`, { reason: 'bad_connection' });
  if (typeof value.runtime_url !== 'string' || value.runtime_url === '')
    throw bad('runtime_url is required', { reason: 'bad_connection' });
  if (value.owner_url !== undefined && typeof value.owner_url !== 'string')
    throw bad('owner_url must be text', { reason: 'bad_connection' });
  if (typeof value.pooled !== 'boolean') throw bad('pooled must be true or false', { reason: 'bad_connection' });
  if (typeof value.tls_mode !== 'string' || !TLS_MODES.includes(value.tls_mode))
    throw bad('tls_mode is not one of the four modes', { reason: 'bad_tls_mode' });
  if (value.ca_pem !== undefined && typeof value.ca_pem !== 'string')
    throw bad('ca_pem must be text', { reason: 'bad_connection' });
  for (const flag of ['acknowledge_unverified', 'local'])
    if (value[flag] !== undefined && typeof value[flag] !== 'boolean')
      throw bad(`${flag} must be true or false`, { reason: 'bad_connection' });
  return value as unknown as Descriptor;
}

export const parseMode = (value: unknown): Mode => {
  if (typeof value !== 'string' || !(MODES as readonly string[]).includes(value))
    throw bad('mode must be one, all or run', { reason: 'bad_mode' });
  return value as Mode;
};

export const parseSql = (value: unknown): string => {
  if (typeof value !== 'string' || value.trim() === '')
    throw bad('sql must be a non-empty text', { reason: 'bad_sql' });
  return value;
};

export const parseParams = (value: unknown): unknown[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw bad('params must be a list', { reason: 'bad_param' });
  return value.map(toParam);
};

export function parseTimeout(value: unknown, name = 'timeout_ms', min = 1): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > 600_000)
    throw bad(`${name} must be a whole number of milliseconds`, { reason: 'bad_timeout' });
  return value;
}

export const parseRole = (value: unknown): 'runtime' | 'owner' => {
  if (value === undefined) return 'runtime';
  if (value !== 'runtime' && value !== 'owner') throw bad('role must be runtime or owner', { reason: 'bad_role' });
  return value;
};

const INT8 = 20;
// A bigint inside the safe integer range reads back as a number, so a count or a counter behaves as it does on SQLite;
// anything larger stays a decimal string, and the data operations keep every bigint as text.
function safeInt8(rows: Input[], fields: { name: string; dataTypeID: number }[] | undefined): Input[] {
  const names = (fields ?? []).filter((field) => field.dataTypeID === INT8).map((field) => field.name);
  if (names.length === 0) return rows;
  for (const row of rows)
    for (const name of names) {
      const value = row[name];
      if (typeof value === 'string') {
        const number = Number(value);
        if (Number.isSafeInteger(number)) row[name] = number;
      }
    }
  return rows;
}

// Runs one statement and shapes the answer as plain data.
export async function runStatement(client: pg.Pool | pg.PoolClient, sql: string, params: unknown[], mode: Mode) {
  const text = translate(sql, params.length);
  const raw = await client.query(params.length > 0 ? { text, values: params } : text);
  const result = Array.isArray(raw) ? raw[raw.length - 1] : raw;
  if (mode === 'run') return { rows: [], row_count: result.rowCount ?? 0 };
  const rows = safeInt8(result.rows as Input[], result.fields);
  if (mode === 'all' && rows.length > MAX_ROWS)
    throw new PluginError('payload_too_large', `the statement returned more than ${MAX_ROWS} rows`, {
      limit: MAX_ROWS,
    });
  const kept = mode === 'one' ? rows.slice(0, 1) : rows;
  return { rows: kept, row_count: kept.length };
}

// Wraps a handler: input must be an object, every failure leaves as a PluginError with the descriptor secrets cut out.
export function guard(handler: (input: Input) => Promise<unknown>): Handler {
  return async (input) => {
    const secrets: string[] = [];
    try {
      if (input !== undefined && !isObject(input)) throw bad('the input must be an object', { reason: 'bad_input' });
      const data = input ?? {};
      if (isObject(data.connection)) {
        try {
          secrets.push(...secretsOf(data.connection as unknown as Descriptor));
        } catch {
          /* checked later */
        }
      }
      return await handler(data);
    } catch (error) {
      throw mapError(error, secrets);
    }
  };
}
