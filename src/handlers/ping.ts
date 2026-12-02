import { poolFor } from '../pool.ts';
import { guard, parseConnection } from './shared.ts';

export const ping = guard(async (input) => {
  const connection = parseConnection(input.connection, false);
  if (!connection) return { ok: true, latency_ms: 0 };
  const started = Date.now();
  await poolFor(connection, 'runtime').query('SELECT 1');
  return { ok: true, latency_ms: Date.now() - started };
});
