// Prints the sha256 and the byte count of the built bundle, for the image allow-list.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
const dir = path.join(root, 'dist', `${manifest.name}-${manifest.version}`);
const entry = JSON.parse(fs.readFileSync(path.join(dir, 'registry-entry.json'), 'utf8'));
console.log(`sha256 ${entry.bundle.sha256}`);
console.log(`bytes ${entry.bundle.bytes}`);
