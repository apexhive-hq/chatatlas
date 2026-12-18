import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(root, 'dist');

if (existsSync(distDir)) {
  rmSync(distDir, { recursive: true, force: true });
}

execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc')], {
  cwd: root,
  stdio: 'inherit',
});

for (const binRel of ['dist/src/cli.js', 'dist/src/mcp-bin.js']) {
  const full = join(root, binRel);
  if (!existsSync(full)) {
    throw new Error(`build:prod missing built binary: ${binRel}`);
  }
  const head = readFileSync(full, 'utf8').slice(0, 64);
  if (!head.startsWith('#!/usr/bin/env node')) {
    throw new Error(`build:prod binary missing node shebang: ${binRel}`);
  }
}

const packOut =
  process.platform === 'win32'
    ? execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm pack --dry-run --json'], { cwd: root, encoding: 'utf8' })
    : execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' });
const packInfo = JSON.parse(packOut);
const files = (Array.isArray(packInfo) ? packInfo[0]?.files : packInfo?.files) ?? [];
const paths = files.map((f) => String(f.path));

for (const required of ['LICENSE', 'README.md', 'SECURITY.md', 'CHANGELOG.md', 'server.json', 'package.json', 'dist/src/cli.js', 'dist/src/mcp-bin.js']) {
  if (!paths.includes(required)) {
    throw new Error(`build:prod tarball missing required file: ${required}`);
  }
}

for (const p of paths) {
  if (
    p.startsWith('tests/') ||
    p.startsWith('dist/tests/') ||
    p.startsWith('scripts/') ||
    p.startsWith('.github/') ||
    p.endsWith('.tgz')
  ) {
    throw new Error(`build:prod tarball must exclude dev path: ${p}`);
  }
}

process.stdout.write(`build:prod verified ${paths.length} packed file(s) cleanly.\n`);
