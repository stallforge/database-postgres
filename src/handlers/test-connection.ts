import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { mapError, PluginError } from '../errors.ts';
import { type Descriptor, poolConfig, type Role, secretsOf } from '../tls.ts';
import { guard, parseConnection } from './shared.ts';

interface Check {
  id: string;
  ok: boolean;
  message: string;
  code: string | null;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(d: Descriptor, role: Role): Promise<pg.Client> {
  // No startup timeout here: a pooler refuses it, and a wrong pooled claim should read as a mismatch, not as unreachable.
  const { statement_timeout: _unused, ...config } = poolConfig(d, role) as ReturnType<typeof poolConfig> & {
    statement_timeout?: number;
  };
  const client = new pg.Client({ ...config, query_timeout: 30_000 });
  client.on('error', () => {});
  await client.connect();
  return client;
}

// Five direct sessions: a pooler shows as a changing backend, a lost session variable or a shared backend.
async function detectPooler(d: Descriptor): Promise<boolean> {
  const clients: pg.Client[] = [];
  try {
    for (let i = 0; i < 5; i += 1) clients.push(await open(d, 'runtime'));
    const [main, ...others] = clients;
    const marker = `probe_${randomBytes(3).toString('hex')}`;
    await main.query(`SET application_name = '${marker}'`);
    const probe = `SELECT pg_backend_pid() AS pid, current_setting('application_name') AS app`;
    const pids = new Set<number>();
    let lost = false;
    for (let i = 0; i < 20; i += 1) {
      await others[i % others.length].query('SELECT pg_backend_pid()');
      let row: { pid: number; app: string };
      if (i % 2 === 0) row = (await main.query(probe)).rows[0];
      else {
        await main.query('BEGIN');
        row = (await main.query(probe)).rows[0];
        await main.query('COMMIT');
      }
      pids.add(row.pid);
      if (row.app !== marker) lost = true;
    }
    const own = new Set<number>();
    for (const client of clients) own.add((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
    return pids.size > 1 || lost || own.size < clients.length;
  } finally {
    await Promise.all(clients.map((client) => client.end().catch(() => {})));
  }
}

// Two sessions through the descriptor each hold a transaction advisory lock; the holds must not overlap.
async function lockHolds(d: Descriptor, role: Role): Promise<boolean> {
  const key = BigInt.asIntN(32, BigInt(`0x${randomBytes(4).toString('hex')}`)).toString();
  const a = await open(d, role);
  const b = await open(d, role);
  try {
    const hold = async (client: pg.Client) => {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [key]);
      const start = performance.now();
      await sleep(400);
      const end = performance.now();
      await client.query('COMMIT');
      return { start, end };
    };
    const [x, y] = await Promise.all([hold(a), hold(b)]);
    return x.end <= y.start + 5 || y.end <= x.start + 5;
  } finally {
    await Promise.all([a, b].map((client) => client.end().catch(() => {})));
  }
}

const USER_RELATIONS = `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'`;

export const testConnection = guard(async (input) => {
  const d = parseConnection(input.connection) as Descriptor;
  poolConfig(d, 'runtime'); // refuses a bad descriptor before any socket opens
  if (d.owner_url) poolConfig(d, 'owner');
  const secrets = secretsOf(d);
  const checks: Check[] = [];
  const facts = {
    server_version: null as string | null,
    server_major: null as number | null,
    pooled_detected: null as boolean | null,
    tls_encrypted: null as boolean | null,
    tls_verified: null as boolean | null,
    tls_error_code: null as string | null,
    extensions: [] as string[],
    target_empty: null as boolean | null,
    runtime_role: null as string | null,
  };
  const add = (id: string, ok: boolean, message: string, code: string | null = null) =>
    checks.push({ id, ok, message, code });
  const failure = (id: string, error: unknown) => {
    const mapped = mapError(error, secrets);
    add(id, false, mapped.message, String(mapped.details.tls_code ?? mapped.details.reason ?? mapped.code));
    return mapped;
  };
  const verifying = d.tls_mode === 'verify-full' || d.tls_mode === 'verify-ca-pinned';

  let runtime: pg.Client | null = null;
  try {
    runtime = await open(d, 'runtime');
    await runtime.query('SELECT 1');
    add('reachable', true, 'the server answered');
  } catch (error) {
    const mapped = failure('reachable', error);
    if (mapped instanceof PluginError && mapped.details.tls_code) {
      facts.tls_error_code = String(mapped.details.tls_code);
      add('tls', false, mapped.message, facts.tls_error_code);
    }
    await runtime?.end().catch(() => {});
    return { ok: false, ready_for_migration: false, checks, facts };
  }

  let owner: pg.Client | null = null;
  try {
    const versionNum = Number((await runtime.query('SHOW server_version_num')).rows[0].server_version_num);
    facts.server_major = Math.floor(versionNum / 10000);
    facts.server_version = String((await runtime.query('SHOW server_version')).rows[0].server_version).split(' ')[0];
    add(
      'version',
      facts.server_major >= 16,
      facts.server_major >= 16
        ? `PostgreSQL ${facts.server_version}`
        : `PostgreSQL ${facts.server_version} is older than 16`,
      facts.server_major >= 16 ? null : 'version_too_old',
    );

    const ssl = (await runtime.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0]?.ssl === true;
    facts.tls_encrypted = ssl;
    facts.tls_verified = ssl && verifying;
    const tlsOk = d.tls_mode === 'plain-local' ? !ssl || ssl : ssl;
    add(
      'tls',
      tlsOk,
      ssl
        ? verifying
          ? 'encrypted and verified'
          : 'encrypted, certificate not verified'
        : d.tls_mode === 'plain-local'
          ? 'plain loopback connection'
          : 'the session is not encrypted',
      tlsOk ? null : 'not_encrypted',
    );

    const role = (
      await runtime.query(`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`)
    ).rows[0];
    facts.runtime_role = role.rolname;
    const owned = (
      await runtime.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')`)
    ).rows[0].n;
    const roleProblem = role.rolsuper
      ? 'is a superuser'
      : role.rolbypassrls
        ? 'bypasses row-level security'
        : owned > 0
          ? 'owns tables'
          : null;
    add(
      'runtime_role',
      roleProblem === null,
      roleProblem === null ? `role ${role.rolname} is a plain application role` : `role ${role.rolname} ${roleProblem}`,
      roleProblem === null ? null : 'runtime_role_too_strong',
    );

    const names = (await runtime.query('SELECT name FROM pg_available_extensions ORDER BY name')).rows.map(
      (r) => r.name as string,
    );
    facts.extensions = names;
    add('extensions', true, `${names.length} extensions are available`);
  } catch (error) {
    failure('runtime_probe', error);
  }

  try {
    if (d.owner_url) {
      owner = await open(d, 'owner');
      await owner.query('BEGIN');
      try {
        await owner.query(`CREATE TABLE dbpg_probe_${randomBytes(4).toString('hex')} (a int)`);
        add('owner_role', true, 'the owner role can create tables');
      } finally {
        await owner.query('ROLLBACK').catch(() => {});
      }
    } else add('owner_role', false, 'no owner URL was given', 'owner_url_missing');
  } catch (error) {
    failure('owner_role', error);
  }

  try {
    const detected = await detectPooler(d);
    facts.pooled_detected = detected;
    add(
      'pooler',
      detected === d.pooled,
      detected === d.pooled
        ? detected
          ? 'a pooler was found, as declared'
          : 'a direct connection, as declared'
        : detected
          ? 'a pooler was found but the descriptor says direct'
          : 'a direct connection but the descriptor says pooled',
      detected === d.pooled ? null : 'pooler_mismatch',
    );
  } catch (error) {
    failure('pooler', error);
  }

  try {
    if (d.pooled) {
      const holds = await lockHolds(d, d.owner_url ? 'owner' : 'runtime');
      add(
        'pooled_lock',
        holds,
        holds ? 'a transaction lock holds through this URL' : 'a transaction lock does not hold through this URL',
        holds ? null : 'lock_not_held',
      );
    } else add('pooled_lock', true, 'a direct connection needs no pooled lock');
  } catch (error) {
    failure('pooled_lock', error);
  }

  try {
    const target = owner ?? runtime;
    const n = (await target.query(USER_RELATIONS)).rows[0].n as number;
    facts.target_empty = n === 0;
    add(
      'target_empty',
      n === 0,
      n === 0 ? 'the database holds no tables' : `the database holds ${n} tables or views`,
      n === 0 ? null : 'target_not_empty',
    );
  } catch (error) {
    failure('target_empty', error);
  }

  await Promise.all([runtime.end().catch(() => {}), owner?.end().catch(() => {})]);
  const passed = (id: string) => checks.find((c) => c.id === id)?.ok === true;
  const ok = ['reachable', 'version', 'tls', 'runtime_role'].every(passed);
  const ready = ok && ['owner_role', 'pooler', 'pooled_lock', 'target_empty'].every(passed);
  return { ok, ready_for_migration: ready, checks, facts };
});
