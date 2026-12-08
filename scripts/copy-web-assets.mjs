import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'src', 'web', 'public');
const dstDir = join(root, 'dist', 'web', 'public');

if (existsSync(srcDir)) {
	mkdirSync(dstDir, { recursive: true });
	cpSync(srcDir, dstDir, { recursive: true });
}
