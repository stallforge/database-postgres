import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN = [/^\.cursor\//, /^\.trail\//, /(^|\/)\.env(\.|$)/, /(^|\/)master\.key/];

function packedPaths(): string[] {
  const out = execFileSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    {
      cwd: root,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    },
  );
  const parsed = JSON.parse(out) as
    | Array<{ files: Array<{ path: string }> }>
    | Record<string, { files: Array<{ path: string }> }>;
  const entry = Array.isArray(parsed) ? parsed[0] : parsed[Object.keys(parsed)[0]];
  return entry.files.map((f) => f.path);
}

test('the packed file list holds no editor rules, trail notes, environment files or master key', () => {
  const paths = packedPaths();
  assert.ok(paths.length > 0);
  assert.deepEqual(
    paths.filter((p) => FORBIDDEN.some((re) => re.test(p))),
    [],
  );
});

test('every tools file named by an npm script is listed in package files', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    files: string[];
    scripts: Record<string, string>;
  };
  const named = new Set<string>();
  for (const script of Object.values(pkg.scripts)) {
    for (const match of script.matchAll(/(?:^|\s)(?:node\s+)?(tools\/[^\s"'`]+)/g)) named.add(match[1]);
  }
  for (const file of named) {
    assert.ok(
      pkg.files.includes(file) || pkg.files.some((entry) => file === entry || file.startsWith(`${entry}/`)),
      `${file} is named by a script but missing from files`,
    );
  }
});
