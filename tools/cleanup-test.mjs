#!/usr/bin/env node
// Forwards to the workspace polyrepo cleanup for this repository.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.resolve(repoRoot, '../workspace/scripts/cleanup-test.mjs');
if (!fs.existsSync(script)) {
  console.error(`cleanup-test: missing ${script} (check out workspace next to this repository)`);
  process.exit(2);
}
const result = spawnSync(
  process.execPath,
  [script, '--repo', 'database-postgres', ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    cwd: repoRoot,
    env: process.env,
  },
);
process.exit(result.status ?? 1);
