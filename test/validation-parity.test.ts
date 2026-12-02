import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { TABLES } from '#contracts/src/data-api/conformance-cases.mjs';
import { createReferenceStore } from '#contracts/src/data-api/reference-store.mjs';
import { dataHarness } from './support/data.ts';
import { startPostgres } from './support/pg-server.mjs';

const server = await startPostgres();
if (!server) test('real server', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
else {
  const ok = { order_id: 'o1', event_id: 'e1', status: 'created', amount: '1', attempts: 0, settled: false };
  const id = 'abc';
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i}`, 1]));
  const cases: [string, string, unknown][] = [
    ['query', 'query', { sql: 'select 1' }],
    ['raw', 'raw', {}],
    ['get', 'get', { table: 'payments' }],
    ['get', 'get', { table: 'payments', id, extra: 1 }],
    ['get', 'get', { table: 'Payments', id }],
    ['get', 'get', { table: 'payments', id: 'bad id!' }],
    ['get', 'get', { table: 'payments', id, fields: [] }],
    ['get', 'get', { table: 'payments', id, fields: ['status', 'status'] }],
    ['get', 'get', { table: 'payments', id, fields: ['nope'] }],
    ['get', 'get', { table: 'nope', id }],
    ['get', 'get', 'text'],
    ['get', 'get', null],
    ['list', 'list', {}],
    ['list', 'list', { table: 'payments', limit: 0 }],
    ['list', 'list', { table: 'payments', limit: 201 }],
    ['list', 'list', { table: 'payments', limit: 1.5 }],
    ['list', 'list', { table: 'payments', where: { status: { eq: 'a', foo: 1 } } }],
    ['list', 'list', { table: 'payments', where: { status: { in: [] } } }],
    ['list', 'list', { table: 'payments', where: { status: {} } }],
    ['list', 'list', { table: 'payments', where: { Status: 'a' } }],
    ['list', 'list', { table: 'payments', where: { nope: 'a' } }],
    ['list', 'list', { table: 'payments', where: { amount: 'a' } }],
    ['list', 'list', { table: 'payments', where: { raw: 'a' } }],
    ['list', 'list', { table: 'payments', where: { attempts: 1 } }],
    ['list', 'list', { table: 'payments', order_by: { column: 'raw' } }],
    ['list', 'list', { table: 'payments', order_by: { column: 'attempts' } }],
    ['list', 'list', { table: 'payments', order_by: { column: 'status', direction: 'up' } }],
    ['list', 'list', { table: 'payments', order_by: { direction: 'asc' } }],
    ['list', 'list', { table: 'payments', cursor: 'not-a-cursor' }],
    ['list', 'list', { table: 'payments', cursor: '' }],
    ['insert', 'insert', { table: 'payments' }],
    ['insert', 'insert', { table: 'payments', row: ok, extra: true }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, nope: 1 } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, id: 'x' } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, tenant_id: 'x' } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, status: null } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, attempts: 1.5 } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, amount: 5 } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, amount: '9223372036854775808' } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, captured_at: '2026-02-30T00:00:00Z' } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, settled: 'yes' } }],
    ['insert', 'insert', { table: 'payments', row: { ...ok, 'Bad-Name': 1 } }],
    ['insert', 'insert', { table: 'payments', row: many(61) }],
    ['insert', 'insert', { table: 'payments', row: { order_id: 'x' } }],
    ['insert', 'insert', { table: 'nope', row: ok }],
    ['insert_if_absent', 'insert_if_absent', { table: 'payments', row: ok }],
    ['insert_if_absent', 'insert_if_absent', { table: 'payments', row: ok, key: ['status'] }],
    ['insert_if_absent', 'insert_if_absent', { table: 'payments', row: { ...ok, event_id: null }, key: ['event_id'] }],
    ['insert_if_absent', 'insert_if_absent', { table: 'payments', row: ok, key: [] }],
    ['update', 'update', { table: 'payments', id, patch: { status: 'x' } }],
    ['update', 'update', { table: 'payments', id, patch: {}, expected_version: 1 }],
    ['update', 'update', { table: 'payments', id, patch: { status: 'x' }, expected_version: 0 }],
    ['update', 'update', { table: 'payments', id, patch: { id: 'x' }, expected_version: 1 }],
    ['update', 'update', { table: 'payments', id, patch: { nope: 1 }, expected_version: 1 }],
    ['update', 'update', { table: 'payments', id, patch: { status: null }, expected_version: 1 }],
    ['delete', 'delete', { table: 'payments' }],
    ['delete', 'delete', { table: 'payments', id, expected_version: 0 }],
    ['delete', 'delete', { table: 'nope', id }],
    ['batch', 'batch', {}],
    ['batch', 'batch', { operations: [] }],
    ['batch', 'batch', { operations: [{ op: 'nope' }] }],
    ['batch', 'batch', { operations: [{ op: 'insert', table: 'payments' }] }],
    ['batch', 'batch', { operations: Array.from({ length: 51 }, () => ({ op: 'delete', table: 'payments', id })) }],
    [
      'batch',
      'batch',
      {
        operations: [{ op: 'delete', table: 'payments', id }],
        preconditions: [{ kind: 'row_exists', table: 'payments' }],
      },
    ],
    [
      'batch',
      'batch',
      {
        operations: [{ op: 'delete', table: 'payments', id }],
        preconditions: [{ kind: 'row_absent', table: 'payments', key: { status: 'x' } }],
      },
    ],
    [
      'batch',
      'batch',
      {
        operations: [{ op: 'delete', table: 'payments', id }],
        preconditions: [{ kind: 'row_absent', table: 'payments', key: {} }],
      },
    ],
    [
      'batch',
      'batch',
      {
        operations: [{ op: 'delete', table: 'payments', id }],
        preconditions: [{ kind: 'version_is', table: 'payments', id, version: 0 }],
      },
    ],
    ['adjust', 'adjust', { table: 'payments', id }],
    ['adjust', 'adjust', { table: 'payments', id, add: {} }],
    ['adjust', 'adjust', { table: 'payments', id, add: { attempts: 1 }, extra: 1 }],
    ['adjust', 'adjust', { table: 'payments', id, add: { attempts: 1.5 } }],
    ['adjust', 'adjust', { table: 'payments', id, add: { attempts: '1x' } }],
    ['adjust', 'adjust', { table: 'payments', id, add: { status: 1 } }],
    ['adjust', 'adjust', { table: 'payments', id, add: { nope: 1 } }],
    ['adjust', 'adjust', { table: 'payments', id, add: { attempts: 1 }, set: { attempts: 2 } }],
    ['adjust', 'adjust', { table: 'payments', id, set: { id: 'x' } }],
    ['adjust', 'adjust', { table: 'payments', id, set: { status: null } }],
    [
      'adjust',
      'adjust',
      {
        table: 'payments',
        id,
        add: { attempts: 1 },
        require: Array.from({ length: 6 }, () => ({ field: 'status', op: 'eq', value: 'a' })),
      },
    ],
    [
      'adjust',
      'adjust',
      { table: 'payments', id, add: { attempts: 1 }, require: [{ field: 'status', op: 'like', value: 'a' }] },
    ],
    [
      'adjust',
      'adjust',
      { table: 'payments', id, add: { attempts: 1 }, require: [{ field: 'raw', op: 'eq', value: 'a' }] },
    ],
    [
      'adjust',
      'adjust',
      { table: 'payments', id, add: { attempts: 1 }, require: [{ field: 'nope', op: 'eq', value: 'a' }] },
    ],
    [
      'adjust',
      'adjust',
      { table: 'payments', id, add: { attempts: 1 }, require: [{ field: 'status', op: 'gt', value: null }] },
    ],
    [
      'adjust',
      'adjust',
      { table: 'payments', id, add: { attempts: 1 }, require: [{ field: 'attempts', op: 'eq', value: 'a' }] },
    ],
  ];

  describe('invalid data API input gives the same code and reason as the reference store', () => {
    test(`${cases.length} cases`, async () => {
      const h = await dataHarness(server);
      const reference = createReferenceStore();
      try {
        await h.prepare('shop', TABLES);
        reference.declare('shop', TABLES);
        const outcome = async (run: () => Promise<unknown> | unknown) => {
          try {
            await run();
            return { code: 'ok', reason: undefined };
          } catch (error: any) {
            return { code: error.code, reason: error.details?.reason };
          }
        };
        const mismatches: string[] = [];
        for (const [label, op, input] of cases) {
          const want = await outcome(() => reference.execute(h.A, 'shop', op, structuredClone(input)));
          const got = await outcome(() => h.backend.execute(h.A, 'shop', op, structuredClone(input)));
          if (want.code === 'ok')
            mismatches.push(
              `${label} ${JSON.stringify(input).slice(0, 80)}: the reference accepted this input; fix the case`,
            );
          else if (want.code !== got.code || want.reason !== got.reason)
            mismatches.push(
              `${label} ${JSON.stringify(input).slice(0, 90)}: reference ${want.code}/${want.reason}, plugin ${got.code}/${got.reason}`,
            );
        }
        assert.deepEqual(mismatches, []);
      } finally {
        await h.close();
      }
    });
  });
}
