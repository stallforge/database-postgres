import { after, before, test } from 'node:test';
import { plainConnection, startPostgres } from './pg-server.mjs';
import { type Opened, openPlugin } from './plugin.ts';

export interface Env {
  server: any;
  database: any;
  connection: ReturnType<typeof plainConnection>;
  plugin: Opened;
}

// Starts one real server for a test file and gives each test body the loaded bundle and a fresh database.
// Without Docker (and without PG_TEST_ADMIN_URL) one test reports "not run" instead of passing silently.
export async function withServer(options: { major?: number } = {}): Promise<Env | null> {
  const server = await startPostgres(options);
  if (!server) {
    test('real server', { skip: 'not run: no Docker and no PG_TEST_ADMIN_URL' }, () => {});
    return null;
  }
  const env: Env = { server, database: null, connection: null as never, plugin: null as never };
  before(async () => {
    env.database = await server.makeDatabase();
    env.connection = plainConnection(env.database);
    env.plugin = await openPlugin();
  });
  after(async () => {
    await env.plugin.close();
    await env.database.drop();
    await server.stop();
  });
  return env;
}
