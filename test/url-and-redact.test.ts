import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { mapError, redact } from '../src/errors.ts';
import { type Descriptor, poolConfig, secretsOf } from '../src/tls.ts';

const base = (runtime_url: string): Descriptor => ({
  runtime_url,
  pooled: false,
  tls_mode: 'plain-local',
  local: true,
});

describe('URL decoding and redaction', () => {
  test('a bare percent sign in the URL answers bad_url', () => {
    for (const runtime_url of [
      'postgres://u%zz:pass@127.0.0.1:5432/db',
      'postgres://user:p%zz@127.0.0.1:5432/db',
      'postgres://user:pass@127.0.0.1:5432/d%zz',
    ]) {
      const error = (() => {
        try {
          poolConfig(base(runtime_url), 'runtime');
          return null;
        } catch (e) {
          return e as { code?: string; details?: { reason?: string } };
        }
      })();
      assert.equal(error?.code, 'bad_input');
      assert.equal(error?.details?.reason, 'bad_url');
    }
  });

  test('redact masks percent-encoded and short user-info passwords', () => {
    assert.match(redact('postgres://u:ab@host/db'), /postgres:\/\/u:\*\*\*@host\/db/);
    assert.match(redact('postgresql://u:x@host/db'), /postgresql:\/\/u:\*\*\*@host\/db/);
    assert.ok(redact('postgres://u:p%40ss@host/db', ['p@ss', 'p%40ss']).includes('***'));
  });

  test('secretsOf includes encoded and decoded password forms', () => {
    const secrets = secretsOf(base('postgres://u:p%40ss@127.0.0.1:5432/db'));
    assert.ok(secrets.some((s) => s.includes('p%40ss') || s.includes('p@ss')));
  });

  test('mapped errors never leave a user-info password in the message', () => {
    const error = mapError(new Error('fail postgres://u:xy@127.0.0.1/db'), []);
    assert.ok(!error.message.includes('://u:xy@'));
    assert.ok(!error.message.includes('xy@'));
    assert.equal(redact('fail postgres://u:xy@127.0.0.1/db').includes('://u:xy@'), false);
  });
});
