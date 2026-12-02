// Keeps THIRD_PARTY_NOTICES.md in step with the dependency closure of pg in the lock file.
// node tools/notices.mjs --check   fails on a missing, extra or changed row
// node tools/notices.mjs --write   rewrites the file
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const file = path.join(root, 'THIRD_PARTY_NOTICES.md');

// The installed copy a package resolves to, looking in the nearest node_modules first.
function resolve(fromKey, name) {
  let base = fromKey;
  for (;;) {
    const key = base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`;
    if (lock.packages[key]) return key;
    if (base === '') return null;
    const cut = base.lastIndexOf('/node_modules/');
    base = cut === -1 ? '' : base.slice(0, cut);
  }
}

export function closure() {
  const start = resolve('', 'pg');
  if (!start) throw new Error('pg is not in the lock file');
  const seen = new Map();
  const queue = [start];
  while (queue.length > 0) {
    const key = queue.pop();
    if (seen.has(key)) continue;
    const entry = lock.packages[key];
    seen.set(key, entry);
    for (const name of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) {
      const next = resolve(key, name);
      if (next) queue.push(next);
    }
  }
  return [...seen.entries()]
    .map(([key, entry]) => ({
      name: key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length),
      version: entry.version,
      license: entry.license ?? 'UNKNOWN',
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

const HEAD = `# Third-party notices

The bundle of this plugin contains the PostgreSQL client library \`pg\` and the packages it depends on.
Each package keeps its own license; the rows below are checked against the lock file by
\`node tools/notices.mjs --check\`.

| Package | Version | License |
| --- | --- | --- |
`;

export const render = (rows) =>
  HEAD + rows.map((row) => `| ${row.name} | ${row.version} | ${row.license} |`).join('\n') + '\n';

export function problems() {
  const rows = closure();
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const listed = new Set(
    text
      .split('\n')
      .filter((line) => line.startsWith('| ') && !line.startsWith('| Package') && !line.startsWith('| ---'))
      .map((line) =>
        line
          .split('|')
          .slice(1, 4)
          .map((cell) => cell.trim())
          .join(' '),
      ),
  );
  const wanted = new Set(rows.map((row) => `${row.name} ${row.version} ${row.license}`));
  return [
    ...[...wanted].filter((row) => !listed.has(row)).map((row) => `missing or changed: ${row}`),
    ...[...listed].filter((row) => !wanted.has(row)).map((row) => `extra: ${row}`),
    ...rows.filter((row) => row.license === 'UNKNOWN').map((row) => `no license in the lock: ${row.name}`),
  ];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--write')) {
    fs.writeFileSync(file, render(closure()));
    console.log(`wrote ${path.basename(file)}`);
  } else if (process.argv.includes('--check')) {
    const found = problems();
    if (found.length > 0) {
      console.error(found.join('\n'));
      process.exit(1);
    }
    console.log('third-party notices are current');
  } else {
    console.error('usage: node tools/notices.mjs --check | --write');
    process.exit(2);
  }
}
