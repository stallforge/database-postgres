import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { closeAll, evictIdlePools, openPoolCount, POOL_IDLE_MS, poolFor } from '../src/pool.ts';
import type { Descriptor } from '../src/tls.ts';

const descriptor = (password: string): Descriptor => ({
  runtime_url: `postgres://u:${password}@127.0.0.1:5432/db`,
  pooled: false,
  tls_mode: 'plain-local',
  local: true,
});

describe('pool lifecycle without a server', () => {
  test('rotated credentials close the old pool when no handle uses it', async () => {
    await closeAll();
    poolFor(descriptor('one'), 'runtime');
    assert.equal(openPoolCount(), 1);
    poolFor(descriptor('two'), 'runtime');
    assert.equal(openPoolCount(), 1);
    await closeAll();
  });

  test('idle pools are closed by eviction; a recently used pool is kept', async () => {
    await closeAll();
    const d = descriptor('idle');
    poolFor(d, 'runtime');
    assert.equal(openPoolCount(), 1);
    assert.equal(await evictIdlePools(Date.now() + POOL_IDLE_MS + 1), 1);
    assert.equal(openPoolCount(), 0);

    poolFor(d, 'runtime');
    assert.equal(await evictIdlePools(Date.now()), 0);
    assert.equal(openPoolCount(), 1);
    await closeAll();
  });
});
