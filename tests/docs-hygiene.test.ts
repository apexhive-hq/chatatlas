import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { helpText } from '../src/helptext.js';

const root = join(import.meta.dirname, '..', '..');

test('package metadata, server.json, LICENSE, SECURITY.md, and CHANGELOG.md match v1.0.0', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
  const srv = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(pkg.name, 'chatatlas');
  assert.equal(pkg.version, '1.0.0');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(srv.name, 'io.github.apexhive-hq/chatatlas');
  assert.equal(srv.version, '1.0.0');

  for (const doc of ['LICENSE', 'README.md', 'SECURITY.md', 'CHANGELOG.md', '.github/workflows/ci.yml']) {
    assert.equal(existsSync(join(root, doc)), true, `missing ${doc}`);
  }
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /1\.0\.0/);
  const security = readFileSync(join(root, 'SECURITY.md'), 'utf8');
  assert.match(security, /apexhive\.hq@proton\.me/);
});

test('README CLI block matches helpText() 1:1 with CRLF normalization', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const cliIdx = readme.indexOf('## CLI');
  assert.ok(cliIdx >= 0);
  const start = readme.indexOf('```\n', cliIdx);
  const end = readme.indexOf('\n```', start + 4);
  assert.ok(start >= 0 && end > start);
  const fenced = readme.slice(start + 4, end);
  assert.equal(fenced, helpText().replace(/\r\n/g, '\n').replace(/\n$/, ''));
});

test('source and public docs contain zero private paths or unlocalized English doc CJK', () => {
  const collectFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) out.push(...collectFiles(full));
      else if (e.isFile()) out.push(full);
    }
    return out;
  };
  const englishDocs = [
    join(root, 'README.md'),
    join(root, 'SECURITY.md'),
    join(root, 'CHANGELOG.md'),
  ];
  const allFiles = [...englishDocs, ...collectFiles(join(root, 'src'))];
  const pathPatterns = [/[A-Z]:\\Users\\/i, /\/Users\/[A-Za-z0-9._-]+\//, /\/home\/[A-Za-z0-9._-]+\//, /\brundll32\b/i];
  for (const file of englishDocs) {
    const txt = readFileSync(file, 'utf8');
    assert.equal(/[\u4e00-\u9fff]/.test(txt), false, `Unexpected CJK text in ${file}`);
  }
  for (const file of allFiles) {
    const txt = readFileSync(file, 'utf8');
    for (const pat of pathPatterns) {
      assert.equal(pat.test(txt), false, `Forbidden pattern ${pat} found in ${file}`);
    }
  }
});

test('npm pack --dry-run ships only clean runtime & doc files', () => {
  const raw =
    process.platform === 'win32'
      ? execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm pack --dry-run --json'], { cwd: root, encoding: 'utf8' })
      : execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' });
  const parsed = JSON.parse(raw);
  const files = (Array.isArray(parsed) ? parsed[0]?.files : parsed?.files) ?? [];
  const names = files.map((f: { path: string }) => f.path);
  assert.ok(names.includes('dist/src/cli.js'));
  assert.ok(names.includes('dist/src/mcp-bin.js'));
  assert.equal(names.some((n: string) => n.startsWith('tests/') || n.startsWith('scripts/') || n.startsWith('.github/')), false);
});
