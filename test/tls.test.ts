import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { opensslAvailable, startPostgres } from './support/pg-server.mjs';
import { openPlugin, rejectsWith } from './support/plugin.ts';

const secure = opensslAvailable() ? await startPostgres({ tls: true }) : null;
const plain = secure ? await startPostgres() : null;

if (!secure || !plain) {
  test('TLS server', { skip: 'not run: needs Docker (not PG_TEST_ADMIN_URL) and openssl' }, () => {});
} else {
  describe('the TLS policy against real servers', () => {
    let db: Awaited<ReturnType<typeof secure.makeDatabase>>;
    let plainDb: Awaited<ReturnType<typeof plain.makeDatabase>>;
    let plugin: Awaited<ReturnType<typeof openPlugin>>;
    const seen: string[] = [];
    const withPassword = (url: string) => url.replace('@127.0.0.1', ':pw-never-checked@localhost');
    const descriptor = (extra: Record<string, unknown>) => ({
      runtime_url: withPassword(db.runtimeUrl),
      pooled: false,
      tls_mode: 'verify-full',
      ...extra,
    });
    const run = (connection: unknown) => plugin.call('query', { connection, sql: 'SELECT 1 AS one', mode: 'one' });
    const fails = async (connection: unknown) => {
      const error = await rejectsWith(run(connection));
      seen.push(JSON.stringify(error));
      return error;
    };

    before(async () => {
      db = await secure.makeDatabase();
      plainDb = await plain.makeDatabase();
      plugin = await openPlugin();
    });
    after(async () => {
      await plugin.close();
      await db.drop();
      await plainDb.drop();
      await secure.stop();
      await plain.stop();
    });

    test('verify-full against a self-made CA fails with the exact code and the choices', async () => {
      const error = await fails(descriptor({}));
      assert.equal(error.code, 'unavailable');
      assert.match(
        String(error.details?.tls_code),
        /SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE/,
      );
      assert.deepEqual(error.details?.choices, ['paste_ca_pem', 'encrypted_unverified']);
    });

    test('verify-ca-pinned with the CA connects over TLS; a wrong CA fails; a missing CA is bad_input', async () => {
      const good = descriptor({ tls_mode: 'verify-ca-pinned', ca_pem: secure.tls?.caPem });
      assert.deepEqual((await run(good)).rows, [{ one: 1 }]);
      const encrypted = await plugin.call('query', {
        connection: good,
        sql: 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
        mode: 'one',
      });
      assert.equal(encrypted.rows[0].ssl, true);
      const wrong = await fails(descriptor({ tls_mode: 'verify-ca-pinned', ca_pem: secure.tls?.otherCaPem }));
      assert.equal(wrong.code, 'unavailable');
      assert.ok(wrong.details?.tls_code);
      const missing = await fails(descriptor({ tls_mode: 'verify-ca-pinned' }));
      assert.equal(missing.code, 'bad_input');
      assert.equal(missing.details?.reason, 'ca_missing');
    });

    test('encrypted-unverified needs the acknowledgement and then connects', async () => {
      const refused = await fails(descriptor({ tls_mode: 'encrypted-unverified' }));
      assert.equal(refused.code, 'bad_input');
      assert.equal(refused.details?.reason, 'acknowledgement_missing');
      const ok = await run(descriptor({ tls_mode: 'encrypted-unverified', acknowledge_unverified: true }));
      assert.deepEqual(ok.rows, [{ one: 1 }]);
    });

    test('plain-local to a non-loopback name fails before a socket opens, unless the host is flagged local', async () => {
      const remote = { runtime_url: 'postgresql://u@db.example.invalid/shop', pooled: false, tls_mode: 'plain-local' };
      const error = await fails(remote);
      assert.equal(error.code, 'bad_input');
      assert.equal(error.details?.reason, 'plain_refused');
      const flagged = await fails({ ...remote, local: true });
      assert.equal(flagged.code, 'unavailable'); // allowed to try, and the name does not resolve
    });

    test('a URL with sslmode or another TLS parameter is refused', async () => {
      for (const name of ['sslmode=disable', 'ssl=true', 'sslrootcert=/x', 'options=-c%20x']) {
        const error = await fails(descriptor({ runtime_url: `${withPassword(db.runtimeUrl)}?${name}` }));
        assert.equal(error.code, 'bad_input');
        assert.equal(error.details?.reason, 'url_tls_parameter');
      }
    });

    test('TLS against a server without TLS fails tls_not_supported and never retries in plain text', async () => {
      const connection = {
        runtime_url: plainDb.runtimeUrl.replace('@127.0.0.1', ':pw-never-checked@127.0.0.1'),
        pooled: false,
        tls_mode: 'encrypted-unverified',
        acknowledge_unverified: true,
      };
      const error = await fails(connection);
      assert.equal(error.code, 'unavailable');
      assert.equal(error.details?.reason, 'tls_not_supported');
      const sessions = await plain.admin('SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = $1', [
        plainDb.runtime,
      ]);
      assert.equal((sessions as any).rows[0].n, 0);
    });

    test('no error holds the CA, the URL or the password text', () => {
      assert.ok(seen.length >= 8);
      for (const text of seen) {
        assert.ok(!text.includes('BEGIN CERTIFICATE'), text);
        assert.ok(!text.includes('pw-never-checked'), text);
        assert.ok(!text.includes(db.runtime), text);
      }
    });
  });
}
