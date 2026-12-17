import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function main() {
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const distDir = join(ROOT, 'dist');
  await mkdir(distDir, { recursive: true });

  const archiveName = `${pkg.name}-${pkg.version}.tar.gz`;
  const archivePath = join(distDir, archiveName);

  const entries = [
    'LICENSE',
    'README.md',
    'package.json',
    'Dockerfile',
    'docker-compose.yml',
    'src',
    'store-templates',
  ];

  await execFileAsync(
    'tar',
    ['-czf', archivePath, '--transform', `s,^,${pkg.name}-${pkg.version}/,`, ...entries],
    { cwd: ROOT },
  );

  const [info, bytes] = await Promise.all([stat(archivePath), readFile(archivePath)]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  console.log(`Built ${archivePath}`);
  console.log(`Size: ${info.size} bytes`);
  console.log(`SHA-256: ${sha256}`);
}

main().catch((err) => {
  console.error(`pack failed: ${err.message}`);
  process.exit(1);
});
