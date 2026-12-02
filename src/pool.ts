import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { PluginError } from './errors.ts';
import { buildMeta, LEDGER, type Meta, type TableDecl } from './tables.ts';
import { type Descriptor, poolConfig, type Role } from './tls.ts';

export const MAX_OPEN_TX = 20;
let idleLimitMs = 30_000;
// Test-only: shortens the idle limit so the rollback of an idle handle can be tested without a long wait.
export const setIdleLimitForTests = (ms: number) => {
  idleLimitMs = ms;
};

interface TxEntry {
  client: pg.PoolClient;
  timer: ReturnType<typeof setTimeout>;
}
const pools = new Map<string, pg.Pool>();
const txs = new Map<string, TxEntry>();
let opening = 0; // begin calls that hold a slot but have no handle yet, so a burst cannot pass the limit

const keyOf = (role: Role, config: pg.PoolConfig) =>
  createHash('sha256')
    .update(JSON.stringify([role, config.host, config.port, config.user, config.password, config.database, config.ssl]))
    .digest('hex');
export const connectionKey = (d: Descriptor, role: Role) => keyOf(role, poolConfig(d, role));

export function poolFor(d: Descriptor, role: Role): pg.Pool {
  const config = poolConfig(d, role);
  const key = keyOf(role, config);
  let pool = pools.get(key);
  if (!pool) {
    pool = new pg.Pool(config);
    pool.on('error', () => {}); // an idle client failing must not crash the host; the next use reports it
    pools.set(key, pool);
  }
  return pool;
}

const arm = (id: string) => {
  const timer = setTimeout(() => void finishTx(id, 'ROLLBACK').catch(() => {}), idleLimitMs);
  timer.unref?.();
  return timer;
};

export async function openTx(d: Descriptor, role: Role, startSql: string): Promise<string> {
  if (txs.size + opening >= MAX_OPEN_TX)
    throw new PluginError('unavailable', 'too many open transactions', { reason: 'tx_limit' });
  opening += 1;
  let client: pg.PoolClient | undefined;
  try {
    client = await poolFor(d, role).connect();
    await client.query(startSql);
  } catch (error) {
    client?.release(true);
    throw error;
  } finally {
    opening -= 1;
  }
  const id = `tx_${randomUUID()}`;
  txs.set(id, { client, timer: arm(id) });
  return id;
}

export function useTx(id: string): pg.PoolClient {
  const entry = txs.get(id);
  if (!entry) throw new PluginError('not_found', 'the transaction is unknown or already finished', { tx: id });
  clearTimeout(entry.timer);
  entry.timer = arm(id);
  return entry.client;
}

export async function finishTx(id: string, sql: 'COMMIT' | 'ROLLBACK'): Promise<void> {
  const entry = txs.get(id);
  if (!entry) throw new PluginError('not_found', 'the transaction is unknown or already finished', { tx: id });
  txs.delete(id);
  clearTimeout(entry.timer);
  try {
    await entry.client.query(sql);
    entry.client.release();
  } catch (error) {
    entry.client.release(true);
    throw error;
  }
}

export const hasTx = (id: string) => txs.has(id);
export const openTxCount = () => txs.size;

export async function closeAll(): Promise<number> {
  for (const id of [...txs.keys()]) await finishTx(id, 'ROLLBACK').catch(() => {});
  const open = [...pools.values()];
  pools.clear();
  metaCache.clear();
  await Promise.allSettled(open.map((pool) => pool.end()));
  return open.length;
}

// Runs fn on one connection inside a transaction started by startSql; commits on success, rolls back on failure.
export async function inTx<T>(
  d: Descriptor,
  role: Role,
  startSql: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await poolFor(d, role).connect();
  let broken = false;
  try {
    await client.query(startSql);
    const answer = await fn(client);
    await client.query('COMMIT');
    return answer;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

// Declarations the data operations need, read from the ledger and kept for a few seconds per connection and plugin.
const metaCache = new Map<string, { at: number; metas: Map<string, Meta> }>();
export const METAS_TTL_MS = 5000;
export const forgetMetas = () => metaCache.clear();

export async function loadMetas(client: pg.PoolClient, key: string, plugin: string): Promise<Map<string, Meta>> {
  const cached = metaCache.get(`${key}|${plugin}`);
  if (cached && Date.now() - cached.at < METAS_TTL_MS) return cached.metas;
  const found = await client.query(`SELECT declaration FROM ${LEDGER} WHERE plugin = $1 ORDER BY table_name`, [plugin]);
  const metas = new Map<string, Meta>();
  for (const row of found.rows) {
    const meta = buildMeta(plugin, row.declaration as TableDecl);
    metas.set(meta.name, meta);
  }
  if (metas.size > 0) metaCache.set(`${key}|${plugin}`, { at: Date.now(), metas });
  return metas;
}
