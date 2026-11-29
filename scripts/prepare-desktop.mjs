import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetDir = path.join(root, 'src-tauri', 'frontend');

await mkdir(targetDir, { recursive: true });
await copyFile(path.join(root, 'index.html'), path.join(targetDir, 'index.html'));
console.log('Prepared desktop frontend from index.html');
