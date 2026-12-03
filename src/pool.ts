import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { PluginError } from './errors.ts';
import { buildMeta, LEDGER, type Meta, type TableDecl } from './tables.ts';
import { type Descriptor, poolConfig, type Role } from './tls.ts';

export const MAX_OPEN_TX = 20;
export const MAX_OPEN_TX_PER_PLUGIN = 5;
export const POOL_IDLE_MS = 300_000;
export const POOLED_STATEMENT_TIMEOUT_MS = 30_000;

let idleLimitMs = 30_000;
// Test-only: shortens the idle limit so the rollback of an idle handle can be tested without a long wait.
export const setIdleLimitForTests = (ms: number) => {
  idleLimitMs = ms;
};

interface TxEntry {
  client: pg.PoolClient;
  timer: ReturnType<typeof setTimeout>;
  key: string;
  plugin: string;
}
interface PoolEntry {
  pool: pg.Pool;
  identity: string;
  lastUsed: number;
}

const pools = new Map<string, PoolEntry>();
const txs = new Map<string, TxEntry>();
let opening = 0;
const openingBy = new Map<string, number>();

const keyOf = (role: Role, config: pg.PoolConfig) =>
  createHash('sha256')
    .update(JSON.stringify([role, config.host, config.port, config.user, config.password, config.database, config.ssl]))
    .digest('hex');
export const connectionKey = (d: Descriptor, role: Role) => keyOf(role, poolConfig(d, role));
const identityOf = (role: Role, c: pg.PoolConfig) => JSON.stringify([role, c.host, c.port, c.user, c.database]);

const pooledStart = (d: Descriptor, startSql: string) =>
  d.pooled && !startSql.includes('statement_timeout')
    ? `${startSql}; SET LOCAL statement_timeout = ${POOLED_STATEMENT_TIMEOUT_MS}`
    : startSql;

const inUse = (key: string) => [...txs.values()].some((t) => t.key === key);

async function retire(key: string) {
  const e = pools.get(key);
  if (!e) return;
  pools.delete(key);
  await e.pool.end().catch(() => {});
}

export function poolFor(d: Descriptor, role: Role): pg.Pool {
  const config = poolConfig(d, role);
  const key = keyOf(role, config);
  const identity = identityOf(role, config);
  let entry = pools.get(key);
  if (!entry) {
    for (const [other, e] of pools) if (e.identity === identity && other !== key && !inUse(other)) void retire(other);
    const pool = new pg.Pool(config);
    pool.on('error', () => {});
    entry = { pool, identity, lastUsed: Date.now() };
    pools.set(key, entry);
  }
  entry.lastUsed = Date.now();
  return entry.pool;
}

export async function evictIdlePools(now = Date.now()): Promise<number> {
  const stale = [...pools].filter(([key, e]) => now - e.lastUsed >= POOL_IDLE_MS && !inUse(key)).map(([key]) => key);
  await Promise.all(stale.map(retire));
  return stale.length;
}

export const openPoolCount = () => pools.size;

let sweep: ReturnType<typeof setInterval> | null = null;
const ensureSweep = () => {
  if (sweep) return;
  sweep = setInterval(() => void evictIdlePools().catch(() => {}), 60_000);
  sweep.unref?.();
};

const arm = (id: string) => {
  const timer = setTimeout(() => void finishTx(id, 'ROLLBACK').catch(() => {}), idleLimitMs);
  timer.unref?.();
  return timer;
};

const unknownTx = (id: string) =>
  new PluginError('not_found', 'the transaction is unknown or already finished', { tx: id });

export async function openTx(d: Descriptor, role: Role, startSql: string, plugin = '_'): Promise<string> {
  const mine = [...txs.values()].filter((t) => t.plugin === plugin).length + (openingBy.get(plugin) ?? 0);
  // The host uses plugin "_" for system-store transactions; only named plugins get the per-plugin cap.
  if (txs.size + opening >= MAX_OPEN_TX || (plugin !== '_' && mine >= MAX_OPEN_TX_PER_PLUGIN))
    throw new PluginError('unavailable', 'too many open transactions', { reason: 'tx_limit' });
  opening += 1;
  openingBy.set(plugin, (openingBy.get(plugin) ?? 0) + 1);
  let client: pg.PoolClient | undefined;
  try {
    ensureSweep();
    client = await poolFor(d, role).connect();
    await client.query(pooledStart(d, startSql));
  } catch (error) {
    client?.release(true);
    throw error;
  } finally {
    opening -= 1;
    openingBy.set(plugin, Math.max(0, (openingBy.get(plugin) ?? 1) - 1));
  }
  const id = `tx_${randomUUID()}`;
  txs.set(id, { client, timer: arm(id), key: connectionKey(d, role), plugin });
  return id;
}

export type TxBinding = { d: Descriptor; role: Role; plugin: string };

export function useTx(id: string, binding?: TxBinding): pg.PoolClient {
  const entry = txs.get(id);
  if (!entry) throw unknownTx(id);
  if (binding) {
    if (entry.key !== connectionKey(binding.d, binding.role) || entry.plugin !== binding.plugin) throw unknownTx(id);
  }
  clearTimeout(entry.timer);
  entry.timer = arm(id);
  return entry.client;
}

export async function finishTx(id: string, sql: 'COMMIT' | 'ROLLBACK', binding?: TxBinding): Promise<void> {
  const entry = txs.get(id);
  if (!entry) throw unknownTx(id);
  if (binding) {
    if (entry.key !== connectionKey(binding.d, binding.role) || entry.plugin !== binding.plugin) throw unknownTx(id);
  }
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
  const open = [...pools.values()].map((e) => e.pool);
  pools.clear();
  metaCache.clear();
  if (sweep) {
    clearInterval(sweep);
    sweep = null;
  }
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
    await client.query(pooledStart(d, startSql));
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
