import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The host side of the SDK has no type declarations, so it is loaded untyped.
const sdk: any = await import('#sdk');
const { createHost, loadPlugin, unloadPlugin, createLoopbackTransport } = sdk;

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const distDir = path.join(root, 'dist', 'database-postgres-0.1.0');
export const NAME = 'database-postgres';

// Builds once when no bundle exists (the tests always run against the built bundle, never the sources).
const newest = (dir: string): number =>
  fs.readdirSync(dir, { withFileTypes: true }).reduce((latest, entry) => {
    const full = path.join(dir, entry.name);
    return Math.max(latest, entry.isDirectory() ? newest(full) : fs.statSync(full).mtimeMs);
  }, 0);

let checked = false;
export function ensureBuilt() {
  const built = path.join(distDir, 'index.mjs');
  if (checked) return;
  checked = true;
  // rebuild when the bundle is missing or older than a source, a tool or the manifest
  const sources = Math.max(
    newest(path.join(root, 'src')),
    newest(path.join(root, 'tools')),
    fs.statSync(path.join(root, 'plugin.json')).mtimeMs,
  );
  if (fs.existsSync(built) && fs.statSync(built).mtimeMs >= sources) return;
  const result = spawnSync(process.execPath, [path.join(root, 'tools/build.mjs')], { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`build failed: ${result.stderr || result.stdout}`);
}

export interface Opened {
  call(handler: string, input?: unknown): Promise<any>;
  loaded: any;
  host: any;
  close(): Promise<any>;
}

// Loads the built bundle through the SDK loader with the driver scan profile.
export async function openPlugin(
  limits: Record<string, number> = { timeoutMs: 60_000, breakerThreshold: 100_000 },
): Promise<Opened> {
  ensureBuilt();
  const host = createHost({ limits });
  const transport = createLoopbackTransport(host);
  const loaded = await loadPlugin({ dir: distDir, host, transport, scanProfile: 'database-driver' });
  if (loaded.state !== 'active') throw new Error(`the bundle did not load: ${loaded.errors.join('; ')}`);
  return {
    loaded,
    host,
    call: (handler, input = {}) => host.callHandler(NAME, handler, input),
    close: () => unloadPlugin(loaded, host),
  };
}

export const rejectsWith = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { code: string; message: string; details: Record<string, any> | null };
  }
  throw new Error('expected the call to fail');
};
