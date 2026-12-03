import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mapError, PluginError, redact } from '../src/errors.ts';
import { withServer } from './support/fixture.ts';
import { rejectsWith } from './support/plugin.ts';

describe('error mapping without a server', () => {
  test('certificate codes name the code and the choices', () => {
    for (const code of [
      'SELF_SIGNED_CERT_IN_CHAIN',
      'DEPTH_ZERO_SELF_SIGNED_CERT',
      'CERT_HAS_EXPIRED',
      'ERR_TLS_CERT_ALTNAME_INVALID',
    ]) {
      const error = mapError(Object.assign(new Error('x'), { code }));
      assert.equal(error.code, 'unavailable');
      assert.equal(error.details.tls_code, code);
      assert.deepEqual(error.details.choices, ['paste_ca_pem', 'encrypted_unverified']);
    }
  });
  test('network codes and SQLSTATE classes map to unavailable (connection)', () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', '08006', '57P01', '53300']) {
      const error = mapError(Object.assign(new Error('x'), { code }));
      assert.equal(error.code, 'unavailable');
      assert.equal(error.details.reason, 'connection');
    }
  });
  test('a PluginError passes through; other SQLSTATEs follow the list', () => {
    const own = new PluginError('not_found', 'x');
    assert.equal(mapError(own), own);
    const pick = (code: string) => mapError(Object.assign(new Error('m'), { code, constraint: 'c1' }));
    assert.equal(pick('23505').code, 'conflict');
    assert.equal(pick('23505').details.constraint, 'c1');
    assert.equal(pick('23502').details.reason, 'not_nullable');
    assert.equal(pick('23514').details.reason, 'out_of_range');
    assert.equal(pick('42501').code, 'forbidden');
    assert.equal(pick('42P01').details.reason, 'unknown_table');
    assert.equal(pick('22003').code, 'bad_input');
    assert.equal(pick('42601').code, 'bad_input');
    assert.equal(pick('XX000').code, 'internal_error');
    assert.equal(pick('40001').details.retryable, true);
    assert.equal(pick('28P01').details.reason, 'auth_failed');
  });

  test('mapped errors never echo a secret from the server message', () => {
    const marker = 'secret-marker-ZZ9';
    for (const code of ['22012', '42601', 'XX000', '']) {
      const error = mapError(Object.assign(new Error(`boom ${marker}`), { code: code || undefined }));
      assert.ok(!error.message.includes(marker), code || 'none');
      assert.ok(!JSON.stringify(error.details ?? {}).includes(marker), code || 'none');
    }
  });
  test('redact cuts secrets of four or more characters, certificates, and long text', () => {
    assert.equal(redact('password hunter22 is x', ['hunter22']), 'password *** is x');
    assert.equal(redact('abc', ['abc']), 'abc');
    assert.ok(!redact('-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----').includes('MIIB'));
    assert.ok(redact('x'.repeat(900)).length <= 503);
  });
  test('redact masks short and encoded URL user-info passwords', () => {
    assert.match(redact('fail postgres://u:a@host/db'), /postgres:\/\/u:\*\*\*@host\/db/);
    assert.match(redact('fail postgresql://u:p%40ss@host/db', ['p@ss', 'p%40ss']), /\*\*\*/);
    assert.ok(!redact('fail postgres://u:ab@host/db').includes('://u:ab@'));
  });
});

const env = await withServer();
if (env) {
  describe('errors provoked on a real server', () => {
    const seen: string[] = [];
    const fails = async (promise: Promise<unknown>) => {
      const error = await rejectsWith(promise);
      seen.push(JSON.stringify(error));
      return error;
    };

    test('unique violation is conflict; syntax error and undefined table are bad_input', async () => {
      const { connection, plugin } = env;
      await plugin.call('query', { connection, role: 'owner', sql: 'CREATE TABLE u (k int UNIQUE)', mode: 'run' });
      await plugin.call('query', { connection, role: 'owner', sql: 'INSERT INTO u VALUES (1)', mode: 'run' });
      const dup = await fails(
        plugin.call('query', { connection, role: 'owner', sql: 'INSERT INTO u VALUES (1)', mode: 'run' }),
      );
      assert.equal(dup.code, 'conflict');
      assert.ok(dup.details?.constraint);
      const syntax = await fails(plugin.call('query', { connection, sql: 'SELEC 1', mode: 'one' }));
      assert.equal(syntax.code, 'bad_input');
      const missing = await fails(
        plugin.call('query', { connection, sql: 'SELECT * FROM no_such_table', mode: 'one' }),
      );
      assert.equal(missing.code, 'bad_input');
      assert.equal(missing.details?.reason, 'unknown_table');
    });

    test('statement timeout is unavailable and retryable', async () => {
      const { connection, plugin } = env;
      const error = await fails(
        plugin.call('query', { connection, sql: 'SELECT pg_sleep(3)', mode: 'one', timeout_ms: 150 }),
      );
      assert.equal(error.code, 'unavailable');
      assert.equal(error.details?.reason, 'statement_timeout');
      assert.equal(error.details?.retryable, true);
    });

    test('lock timeout is unavailable and retryable; a deadlock is conflict and retryable', async () => {
      const { connection, plugin } = env;
      await plugin.call('query', {
        connection,
        role: 'owner',
        sql: 'CREATE TABLE l (id int PRIMARY KEY, v int)',
        mode: 'run',
      });
      await plugin.call('query', {
        connection,
        role: 'owner',
        sql: 'INSERT INTO l VALUES (1, 0), (2, 0)',
        mode: 'run',
      });
      const a = (await plugin.call('begin', { connection, role: 'owner' })).tx;
      const b = (await plugin.call('begin', { connection, role: 'owner', lock_timeout_ms: 150 })).tx;
      await plugin.call('tx_query', { tx: a, sql: 'UPDATE l SET v = 1 WHERE id = 1', mode: 'run' });
      const timeout = await fails(
        plugin.call('tx_query', { tx: b, sql: 'UPDATE l SET v = 2 WHERE id = 1', mode: 'run' }),
      );
      assert.equal(timeout.details?.reason, 'lock_timeout');
      assert.equal(timeout.details?.retryable, true);
      await plugin.call('rollback', { tx: b });
      await plugin.call('rollback', { tx: a });

      const c = (await plugin.call('begin', { connection, role: 'owner' })).tx;
      const d = (await plugin.call('begin', { connection, role: 'owner' })).tx;
      await plugin.call('tx_query', { tx: c, sql: 'UPDATE l SET v = 1 WHERE id = 1', mode: 'run' });
      await plugin.call('tx_query', { tx: d, sql: 'UPDATE l SET v = 1 WHERE id = 2', mode: 'run' });
      const first = plugin.call('tx_query', { tx: c, sql: 'UPDATE l SET v = 2 WHERE id = 2', mode: 'run' });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const second = plugin.call('tx_query', { tx: d, sql: 'UPDATE l SET v = 2 WHERE id = 1', mode: 'run' });
      const results = await Promise.allSettled([first, second]);
      const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(failed.length, 1);
      seen.push(JSON.stringify(failed[0].reason));
      assert.equal(failed[0].reason.code, 'conflict');
      assert.equal(failed[0].reason.details.retryable, true);
      await plugin.call('rollback', { tx: c });
      await plugin.call('rollback', { tx: d });
    });

    test('no captured error holds a URL, a password or a certificate', () => {
      assert.ok(seen.length >= 5);
      for (const text of seen) {
        assert.ok(!/postgres(ql)?:\/\//.test(text), text);
        assert.ok(!text.includes('BEGIN CERTIFICATE'), text);
        assert.ok(!text.includes(env.database.runtimeUrl), text);
      }
    });
  });
}
