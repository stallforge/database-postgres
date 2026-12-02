import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, 'THIRD_PARTY_NOTICES.md');
const run = () => spawnSync(process.execPath, ['tools/notices.mjs', '--check'], { cwd: root, encoding: 'utf8' });

test('the notices file matches the dependency closure of pg in the lock file', () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test('a missing row and an extra row both fail the check', () => {
  const original = fs.readFileSync(file, 'utf8');
  try {
    fs.writeFileSync(file, original.replace(/^\| xtend .*\n/m, ''));
    const missing = run();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /missing or changed: xtend/);
    fs.writeFileSync(file, `${original}| not-a-package | 1.0.0 | MIT |\n`);
    const extra = run();
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /extra: not-a-package/);
  } finally {
    fs.writeFileSync(file, original);
  }
});

test('every listed package states a license', () => {
  const rows = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => /^\| [a-z]/.test(line) && !line.startsWith('| ---'));
  assert.ok(rows.length >= 10);
  for (const row of rows) assert.doesNotMatch(row, /UNKNOWN/);
});
