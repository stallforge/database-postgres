import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { PluginError } from './errors.ts';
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

export function poolFor(d: Descriptor, role: Role): pg.Pool {
  const config = poolConfig(d, role);
  const key = createHash('sha256')
    .update(JSON.stringify([role, config.host, config.port, config.user, config.password, config.database, config.ssl]))
    .digest('hex');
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
  await Promise.allSettled(open.map((pool) => pool.end()));
  return open.length;
}
