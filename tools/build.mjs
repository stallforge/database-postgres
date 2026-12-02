// Builds the plugin into one reproducible file, checks it against the scan (the driver profile must pass, the
// default profile must fail), records the built-ins it imports and writes the dist folder.
// Usage: node tools/build.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { writeBundle } from '#cli/bundle';
import { validateManifestText } from '#contracts/src/manifest/validate.mjs';
import { DRIVER_NODE_BUILTINS, formatFinding, SCAN_PROFILES, SDK_PACKAGE, scan } from '#sdk/scan';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EMPTY = '\0empty-module';

// The optional native driver path (pg-native, and the pg file that loads it) is replaced by an empty module so the
// bundle holds only the pure JavaScript driver.
// `pgpass` reads a password file from the home folder: the descriptor sets every field, so ambient password files
// are refused by replacing the package with a function that finds nothing. `util/types` is replaced by the one
// helper pg uses from it (a date check), so the bundle needs no extra built-in.
// `pg-connection-string` loads fs only to read certificate files named in a URL; the URL parameters are refused by
// the plugin, so its fs is replaced by one that refuses.
const STUBS = {
  '\0fs-stub': "module.exports = { readFileSync() { throw new Error('this bundle does not read files'); } };",
  '\0pgpass-stub': 'module.exports = function pgpass(_connection, done) { done(undefined); };',
  '\0util-types-stub':
    "module.exports = { isDate: (value) => value instanceof Date || Object.prototype.toString.call(value) === '[object Date]' };",
};
const withoutNative = {
  name: 'without-native-driver',
  resolveId(source, importer) {
    if ((source === 'fs' || source === 'node:fs') && /pg-connection-string/.test(importer ?? '')) return '\0fs-stub';
    if (source === 'pg-native' || /(^|\/)pg\/lib\/native(\/index(\.js)?)?$/.test(source)) return EMPTY;
    if (source === 'pgpass') return '\0pgpass-stub';
    if (source === 'util/types' || source === 'node:util/types') return '\0util-types-stub';
    return null;
  },
  load(id) {
    if (id === EMPTY) return 'export default {};';
    return STUBS[id] ?? null;
  },
};

export async function buildOnce(index = 0, minify = true) {
  const out = fs.mkdtempSync(
    path.join(os.tmpdir(), index === 0 ? 'bundle-' : 'bundle-second-build-in-a-longer-folder-name-'),
  );
  const file = path.join(out, 'index.mjs');
  let bundle;
  try {
    bundle = await rolldown({
      input: path.join(root, 'src/index.ts'),
      platform: 'node',
      external: [SDK_PACKAGE],
      plugins: [withoutNative],
      logLevel: 'silent',
    });
    const { output } = await bundle.write({ file, format: 'esm', minify, sourcemap: false });
    return { bytes: fs.readFileSync(file), imports: output[0].imports };
  } finally {
    await bundle?.close();
    fs.rmSync(out, { recursive: true, force: true });
  }
}

export async function main() {
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const checked = validateManifestText(JSON.stringify(raw));
  if (!checked.ok) throw new Error(`plugin.json is not valid: ${checked.errors.join('; ')}`);
  const first = await buildOnce(0);
  const second = await buildOnce(1);
  if (!first.bytes.equals(second.bytes)) throw new Error('two clean builds gave different bytes');
  const text = first.bytes.toString('utf8');

  const driver = scan(text, { capabilities: checked.manifest.capabilities, profile: 'database-driver' });
  if (!driver.ok)
    throw new Error(
      `the bundle fails the driver scan profile:\n${driver.errors.map((f) => formatFinding(f, 'index.mjs')).join('\n')}`,
    );
  const plain = scan(text, { capabilities: checked.manifest.capabilities });
  if (plain.ok) throw new Error('the bundle passes the default scan; the driver profile is no longer needed');

  // Rolldown turns the driver's own require calls into createRequire(import.meta.url), which the scan cannot follow
  // in the minified file. A readable build of the same input lists the literal names passed to __require.
  const readable = (await buildOnce(2, false)).bytes.toString('utf8');
  const required = new Set();
  for (const match of readable.matchAll(/__require\((["'`])([^"'`]+)\1\)/g))
    required.add(match[2].replace(/^node:/, ''));
  if (/__require\((?!["'`])/.test(readable)) throw new Error('the bundle requires a name that is not a literal');
  const builtins = [
    ...new Set([...first.imports.filter((id) => id.startsWith('node:')).map((id) => id.slice(5)), ...required]),
  ].sort();
  const bare = first.imports.filter((id) => !id.startsWith('node:') && id !== SDK_PACKAGE);
  if (bare.length) throw new Error(`the bundle imports packages that are not bundled: ${bare.join(', ')}`);
  const allowed = new Set([...DRIVER_NODE_BUILTINS, ...(SCAN_PROFILES['database-driver'].allowNode ?? [])]);
  const extra = builtins.filter(
    (name) =>
      !allowed.has(name) && !['buffer', 'util', 'events', 'path', 'url', 'assert', 'string_decoder'].includes(name),
  );
  if (extra.length) throw new Error(`the bundle imports built-ins outside the driver profile: ${extra.join(', ')}`);

  const outRoot = path.join(root, 'dist');
  const { dir, entry } = writeBundle({ outRoot, raw, manifest: checked.manifest, bundle: first.bytes });
  fs.writeFileSync(path.join(outRoot, 'builtins.json'), `${JSON.stringify(builtins, null, 2)}\n`);
  console.log(`built ${path.relative(root, dir)} (${entry.bundle.bytes} bytes, sha256 ${entry.bundle.sha256})`);
  console.log(`built-ins: ${builtins.join(', ')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
