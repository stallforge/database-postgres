import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { beginSql, translate } from '../src/sql.ts';

const cases: [string, string, unknown[]][] = [
  ['markers in order', 'SELECT ? , ?', [1, 2]],
  ['double question mark is literal', "SELECT 'a' WHERE x ?? 'k' AND y = ?", [1]],
  ['single-quoted string with a doubled quote', "SELECT 'it''s ?' , ?", [1]],
  ['E string with an escaped quote', "SELECT E'it\\'s ?' , ?", [1]],
  ['quoted identifier', 'SELECT "what?" , ?', [1]],
  ['line comment', 'SELECT 1 -- really?\n , ?', [1]],
  ['nested block comment', 'SELECT /* a /* b? */ c? */ ?', [1]],
  ['dollar quote with no tag', 'SELECT $$ ? $$ , ?', [1]],
  ['dollar quote with a tag', 'SELECT $tag$ ? $tag$ , ?', [1]],
  ['existing numbered marker', 'SELECT $1', []],
  ['jsonb operator and literal', "SELECT data @> ? AND 'a?b' = ?", [1, 2]],
];

describe('parameter marker translation', () => {
  const expected: Record<string, string> = {
    'markers in order': 'SELECT $1 , $2',
    'double question mark is literal': "SELECT 'a' WHERE x ? 'k' AND y = $1",
    'single-quoted string with a doubled quote': "SELECT 'it''s ?' , $1",
    'E string with an escaped quote': "SELECT E'it\\'s ?' , $1",
    'quoted identifier': 'SELECT "what?" , $1',
    'line comment': 'SELECT 1 -- really?\n , $1',
    'nested block comment': 'SELECT /* a /* b? */ c? */ $1',
    'dollar quote with no tag': 'SELECT $$ ? $$ , $1',
    'dollar quote with a tag': 'SELECT $tag$ ? $tag$ , $1',
    'existing numbered marker': 'SELECT $1',
    'jsonb operator and literal': "SELECT data @> $1 AND 'a?b' = $2",
  };
  for (const [name, sql, params] of cases)
    test(name, () => {
      assert.equal(translate(sql, params.length), expected[name]);
    });

  test('a count that differs from the values fails bad_input with param_count', () => {
    for (const [sql, count] of [
      ['SELECT ?', 0],
      ['SELECT 1', 1],
      ['SELECT ?, ?', 1],
    ] as const)
      assert.throws(
        () => translate(sql, count),
        (error: { code: string; details: { reason: string } }) =>
          error.code === 'bad_input' && error.details.reason === 'param_count',
      );
  });
});

describe('begin statement', () => {
  test('isolation, local timeouts and scope in one simple-protocol string', () => {
    assert.equal(beginSql(), 'BEGIN ISOLATION LEVEL READ COMMITTED');
    assert.equal(
      beginSql({
        isolation: 'serializable',
        lock_timeout_ms: 5,
        statement_timeout_ms: 7,
        scope: { tenant_id: 't1', store_id: null },
      }),
      "BEGIN ISOLATION LEVEL SERIALIZABLE; SET LOCAL lock_timeout = 5; SET LOCAL statement_timeout = 7; SELECT set_config('app.tenant', 't1', true), set_config('app.store', '', true)",
    );
  });
  test('a scope id with a quote or a space, and a non-integer timeout, fail bad_input', () => {
    for (const bad of ["t'1", 't 1', 'a;b', 'x'.repeat(65)])
      assert.throws(
        () => beginSql({ scope: { tenant_id: bad, store_id: 's' } }),
        (e: { code: string }) => e.code === 'bad_input',
      );
    assert.throws(
      () => beginSql({ lock_timeout_ms: 1.5 }),
      (e: { code: string }) => e.code === 'bad_input',
    );
    assert.throws(
      () => beginSql({ statement_timeout_ms: -1 }),
      (e: { code: string }) => e.code === 'bad_input',
    );
  });
});
