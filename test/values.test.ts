import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { toParam } from '../src/values.ts';
import { withServer } from './support/fixture.ts';

describe('parameter conversion', () => {
  test('scalars pass, undefined is null, arrays and objects are JSON text', () => {
    assert.equal(toParam('a'), 'a');
    assert.equal(toParam(3), 3);
    assert.equal(toParam(true), true);
    assert.equal(toParam(undefined), null);
    assert.equal(toParam(null), null);
    assert.equal(toParam([1, 2]), '[1,2]');
    assert.equal(toParam({ a: 1 }), '{"a":1}');
  });
  test('NaN, infinity, functions and bigint fail bad_input', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, () => 1, 10n])
      assert.throws(
        () => toParam(value),
        (e: { code: string }) => e.code === 'bad_input',
      );
  });
});

const env = await withServer();
if (env) {
  describe('values from a real server', () => {
    test('a large bigint and numeric are decimal strings, times are UTC ISO, date text, bytea base64, json parsed', async () => {
      const { connection, plugin } = env;
      const { rows } = await plugin.call('query', {
        connection,
        mode: 'one',
        sql: `SELECT 9223372036854775807::bigint AS b, 1.50::numeric AS n,
          '2024-01-02 03:04:05+02'::timestamptz AS tz, '2024-01-02 03:04:05'::timestamp AS ts,
          '2024-01-02'::date AS d, '\\x68690a'::bytea AS by, '{"a":[1]}'::jsonb AS j,
          true AS t, 4::int4 AS i, 'infinity'::timestamptz AS inf`,
      });
      assert.deepEqual(rows[0], {
        b: '9223372036854775807',
        n: '1.50',
        tz: '2024-01-02T01:04:05.000Z',
        ts: '2024-01-02T03:04:05.000Z',
        d: '2024-01-02',
        by: 'aGkK',
        j: { a: [1] },
        t: true,
        i: 4,
        inf: 'infinity',
      });
    });

    test('a bigint in the safe integer range is a number, a larger one stays text, a count is a number', async () => {
      const { connection, plugin } = env;
      const { rows } = await plugin.call('query', {
        connection,
        mode: 'one',
        sql: `SELECT 42::bigint AS small, 9007199254740991::bigint AS edge, 9007199254740992::bigint AS over,
          -9007199254740991::bigint AS low, (SELECT count(*) FROM generate_series(1, 3)) AS counted,
          '42'::text AS text_digits, 5::numeric AS numeric_five`,
      });
      assert.deepEqual(rows[0], {
        small: 42,
        edge: 9007199254740991,
        over: '9007199254740992',
        low: -9007199254740991,
        counted: 3,
        text_digits: '42',
        numeric_five: '5',
      });
    });

    test('a session in another time zone still gives UTC strings', async () => {
      const { connection, plugin } = env;
      const tx = (await plugin.call('begin', { connection })).tx;
      await plugin.call('tx_query', { tx, sql: "SET LOCAL TIME ZONE 'Asia/Tokyo'", mode: 'run' });
      const { rows } = await plugin.call('tx_query', {
        tx,
        sql: "SELECT '2024-06-01 12:00:00+00'::timestamptz AS tz, '2024-06-01 12:00:00'::timestamp AS ts",
        mode: 'one',
      });
      await plugin.call('rollback', { tx });
      assert.deepEqual(rows[0], { tz: '2024-06-01T12:00:00.000Z', ts: '2024-06-01T12:00:00.000Z' });
    });

    test('arrays and objects arrive as JSON text and a jsonb insert round-trips', async () => {
      const { connection, plugin } = env;
      await plugin.call('query', {
        connection,
        role: 'owner',
        sql: 'CREATE TABLE docs (id int, body jsonb)',
        mode: 'run',
      });
      await plugin.call('query', {
        connection,
        role: 'owner',
        sql: 'INSERT INTO docs VALUES (?, ?), (?, ?)',
        params: [1, { a: [1, 'x'], b: null }, 2, [1, 2, 3]],
        mode: 'run',
      });
      const out = await plugin.call('query', {
        connection,
        role: 'owner',
        sql: 'SELECT id, body FROM docs ORDER BY id',
        mode: 'all',
      });
      assert.deepEqual(out.rows, [
        { id: 1, body: { a: [1, 'x'], b: null } },
        { id: 2, body: [1, 2, 3] },
      ]);
      const hit = await plugin.call('query', {
        connection,
        role: 'owner',
        sql: "SELECT id FROM docs WHERE body @> ?::jsonb AND 'a?b' = ?",
        params: [{ a: [1] }, 'a?b'],
        mode: 'all',
      });
      assert.deepEqual(hit.rows, [{ id: 1 }]);
    });

    test('over 1000 rows with mode all fails payload_too_large; one returns the first row; run counts', async () => {
      const { connection, plugin } = env;
      await assert.rejects(
        plugin.call('query', { connection, sql: 'SELECT g FROM generate_series(1, 1001) g', mode: 'all' }),
        (e: { code: string }) => e.code === 'payload_too_large',
      );
      const one = await plugin.call('query', {
        connection,
        sql: 'SELECT g FROM generate_series(5, 9) g ORDER BY g',
        mode: 'one',
      });
      assert.deepEqual(one, { rows: [{ g: 5 }], row_count: 1 });
      const run = await plugin.call('query', {
        connection,
        role: 'owner',
        sql: 'CREATE TEMP TABLE x AS SELECT 1',
        mode: 'run',
      });
      assert.equal(run.row_count, 1);
    });
  });
}
