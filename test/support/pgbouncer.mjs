// Test support: PgBouncer in transaction mode in front of a test server, started with docker on the host network.
// Trust authentication on loopback; no password exists. Answers null when the image is not present locally.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

export const PGBOUNCER_IMAGE = process.env.PGBOUNCER_TEST_IMAGE ?? 'edoburu/pgbouncer:v1.23.1-p1';
const imagePresent = () => spawnSync('docker', ['image', 'inspect', PGBOUNCER_IMAGE], { stdio: 'ignore' }).status === 0;
const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

/** @param {{ host: string, port: string | number, database: string, users: string[] }} upstream */
export async function startPgBouncer({ host, port, database, users }) {
  if (!imagePresent()) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pgb-'));
  fs.chmodSync(dir, 0o755);
  const listen = await freePort();
  fs.writeFileSync(
    path.join(dir, 'pgbouncer.ini'),
    [
      '[databases]',
      `${database} = host=${host} port=${port}`,
      '',
      '[pgbouncer]',
      'listen_addr = 127.0.0.1',
      `listen_port = ${listen}`,
      'auth_type = trust',
      'auth_file = /cfg/userlist.txt',
      'pool_mode = transaction',
      'max_client_conn = 100',
      'default_pool_size = 2',
      'ignore_startup_parameters = extra_float_digits,options',
      'unix_socket_dir =',
      'server_tls_sslmode = disable',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'userlist.txt'), users.map((user) => `"${user}" ""\n`).join(''));
  const name = `pgb-${randomBytes(4).toString('hex')}`;
  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '--name',
      name,
      '--network',
      'host',
      '-v',
      `${dir}:/cfg:ro`,
      '--entrypoint',
      'pgbouncer',
      PGBOUNCER_IMAGE,
      '/cfg/pgbouncer.ini',
    ],
    { encoding: 'utf8' },
  );
  if (run.status !== 0) return null;
  const stop = () => {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return {
    port: listen,
    stop,
    // URL of a role through the pooler, once the pooler answers.
    async url(user) {
      const url = `postgresql://${user}@127.0.0.1:${listen}/${database}`;
      let last;
      for (let i = 0; i < 40; i += 1) {
        const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 });
        try {
          await client.connect();
          await client.query('SELECT 1');
          await client.end();
          return url;
        } catch (error) {
          last = error;
          await client.end().catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }
      const logs = spawnSync('docker', ['logs', '--tail', '15', name], { encoding: 'utf8' });
      stop();
      throw new Error(`the pooler did not become ready: ${last?.message}\n${logs.stdout}${logs.stderr}`);
    },
  };
}
