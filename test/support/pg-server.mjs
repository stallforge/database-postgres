// Test support: a real PostgreSQL for the tests. PG_TEST_ADMIN_URL selects an existing server (a CI service
// container); otherwise a throwaway postgres:<major> container is started on a random loopback port. Authentication
// is trust on loopback, so no password exists anywhere. Without Docker the helper answers `null` and the tests report
// "not run".
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

const sh = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe', ...options });
const rand = () => randomBytes(5).toString('hex');
const quote = (name) => `"${name.replace(/"/g, '""')}"`;

export const dockerAvailable = () => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
export const opensslAvailable = () => spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

async function waitFor(url, attempts = 90) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch (error) {
      last = error;
      await client.end().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`the test server did not become ready: ${last?.message}`);
}

// Makes a self-signed CA and a server certificate for localhost and 127.0.0.1 in a temporary folder.
export function makeCertificates() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tls-'));
  const run = (...args) => sh('openssl', args, { cwd: dir });
  run(
    'req',
    '-new',
    '-x509',
    '-nodes',
    '-days',
    '2',
    '-newkey',
    'rsa:2048',
    '-keyout',
    'ca.key',
    '-out',
    'ca.crt',
    '-subj',
    '/CN=test-ca',
  );
  run(
    'req',
    '-new',
    '-nodes',
    '-newkey',
    'rsa:2048',
    '-keyout',
    'server.key',
    '-out',
    'server.csr',
    '-subj',
    '/CN=localhost',
  );
  fs.writeFileSync(path.join(dir, 'ext.cnf'), 'subjectAltName=DNS:localhost,IP:127.0.0.1\n');
  run(
    'x509',
    '-req',
    '-in',
    'server.csr',
    '-CA',
    'ca.crt',
    '-CAkey',
    'ca.key',
    '-CAcreateserial',
    '-out',
    'server.crt',
    '-days',
    '2',
    '-extfile',
    'ext.cnf',
  );
  // a second CA that never signed the server, for the wrong-CA case
  run(
    'req',
    '-new',
    '-x509',
    '-nodes',
    '-days',
    '2',
    '-newkey',
    'rsa:2048',
    '-keyout',
    'other.key',
    '-out',
    'other.crt',
    '-subj',
    '/CN=other-ca',
  );
  return {
    dir,
    caPem: fs.readFileSync(path.join(dir, 'ca.crt'), 'utf8'),
    otherCaPem: fs.readFileSync(path.join(dir, 'other.crt'), 'utf8'),
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** @param {{ major?: number, tls?: boolean }} [options] */
export async function startPostgres({ major = Number(process.env.PG_TEST_MAJOR ?? 18), tls = false } = {}) {
  let name = null;
  let certs = null;
  let adminUrl = process.env.PG_TEST_ADMIN_URL;
  if (adminUrl && tls) return null; // a shared server cannot be switched to TLS
  if (!adminUrl) {
    if (!dockerAvailable()) return null;
    name = `pgtest-${major}-${rand()}`;
    const args = ['create', '--name', name, '-p', '127.0.0.1::5432', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust'];
    if (tls) {
      certs = makeCertificates();
      args.push(
        `postgres:${major}`,
        'sh',
        '-c',
        'mkdir -p /tls && cp /staging/server.crt /staging/server.key /tls/ && chown postgres:postgres /tls/* && chmod 600 /tls/server.key && exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/tls/server.crt -c ssl_key_file=/tls/server.key',
      );
    } else {
      args.push(`postgres:${major}`, 'postgres', '-c', 'max_connections=200');
    }
    sh('docker', args);
    if (tls) sh('docker', ['cp', certs.dir, `${name}:/staging`]);
    sh('docker', ['start', name]);
    const mapping = sh('docker', ['port', name, '5432/tcp']).trim().split('\n')[0];
    const port = mapping.split(':').pop();
    adminUrl = `postgresql://postgres@127.0.0.1:${port}/postgres`;
  }
  if (!tls || !certs) await waitFor(adminUrl);
  else {
    // the TLS server refuses plain-text verification here, so wait through an unverified encrypted connection
    const probe = async () => {
      const client = new pg.Client({
        connectionString: adminUrl,
        ssl: { rejectUnauthorized: false },
        connectionTimeoutMillis: 2000,
      });
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
    };
    let ok = false;
    for (let i = 0; i < 90 && !ok; i += 1) {
      try {
        await probe();
        ok = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (!ok) throw new Error('the TLS test server did not become ready');
  }

  const admin = async (sql, params = []) => {
    const client = new pg.Client({ connectionString: adminUrl, ssl: tls ? { rejectUnauthorized: false } : undefined });
    await client.connect();
    try {
      return await client.query(sql, params);
    } finally {
      await client.end();
    }
  };
  const { host, port } = new URL(adminUrl);
  const base = (user, database) => `postgresql://${user}@${new URL(adminUrl).host}/${database}`;
  void host;
  void port;

  return {
    adminUrl,
    major: Number((await admin('SHOW server_version_num')).rows[0].server_version_num.slice(0, 2)),
    tls: certs ? { caPem: certs.caPem, otherCaPem: certs.otherCaPem } : undefined,
    admin,
    /** A fresh database with an owner role and a runtime role (no superuser, no BYPASSRLS). */
    async makeDatabase() {
      const id = rand();
      const owner = `own_${id}`;
      const runtime = `rt_${id}`;
      const database = `db_${id}`;
      await admin(`CREATE ROLE ${quote(owner)} LOGIN`);
      await admin(`CREATE ROLE ${quote(runtime)} LOGIN`);
      await admin(`CREATE DATABASE ${quote(database)} OWNER ${quote(owner)}`);
      await admin(`REVOKE ALL ON DATABASE ${quote(database)} FROM PUBLIC`);
      await admin(`GRANT CONNECT ON DATABASE ${quote(database)} TO ${quote(runtime)}`);
      // the owner role owns the database; the public schema must be usable by it
      const client = new pg.Client({
        connectionString: base('postgres', database),
        ssl: tls ? { rejectUnauthorized: false } : undefined,
      });
      await client.connect();
      await client.query(`ALTER SCHEMA public OWNER TO ${quote(owner)}`);
      await client.query(`GRANT USAGE ON SCHEMA public TO ${quote(runtime)}`);
      await client.end();
      return {
        owner,
        runtime,
        database,
        ownerUrl: base(owner, database),
        runtimeUrl: base(runtime, database),
        adminDatabaseUrl: base('postgres', database),
        async drop() {
          await admin(`DROP DATABASE IF EXISTS ${quote(database)} WITH (FORCE)`);
          await admin(`DROP ROLE IF EXISTS ${quote(runtime)}`);
          await admin(`DROP ROLE IF EXISTS ${quote(owner)}`);
        },
      };
    },
    async stop() {
      if (name) spawnSync('docker', ['rm', '-f', '-v', name], { stdio: 'ignore' });
      certs?.remove();
    },
  };
}

// The connection descriptor the host would send for a plain loopback test database.
export const plainConnection = (database) => ({
  runtime_url: database.runtimeUrl,
  owner_url: database.ownerUrl,
  pooled: false,
  tls_mode: 'plain-local',
});
