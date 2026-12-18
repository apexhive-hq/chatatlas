import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(root, 'dist', 'src', 'cli.js');

function runCliSync(args, cwd = root) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
}

// 1. --help & --version
const helpOut = runCliSync(['--help']);
assert.match(helpOut, /chatatlas 1\.0\.0/);
assert.match(helpOut, /stitch <query>/);
const verOut = runCliSync(['--version']).trim();
assert.equal(verOut, '1.0.0');

// 2. --demo from an empty directory leaves 0 leftover files
const emptyDir = mkdtempSync(join(tmpdir(), 'chatatlas-empty-'));
try {
  const demoOut = runCliSync(['--demo', '--json'], emptyDir);
  const parsed = JSON.parse(demoOut);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.scopeBlockedPersonal, true);
  assert.equal(parsed.secretRedactedInDefault, true);
  assert.equal(parsed.secretRestoredWithReveal, true);
  assert.ok(parsed.stitchedOmittedChapters >= 2);
  assert.equal(readdirSync(emptyDir).length, 0, 'emptyDir must have zero leftovers after --demo');
} finally {
  rmSync(emptyDir, { recursive: true, force: true });
}

// 3. Real CLI lifecycle: init -> import -> sync -> search -> stitch -> export -> doctor -> mcp --scope company
const workDir = mkdtempSync(join(tmpdir(), 'chatatlas-e2e-'));
try {
  const atlasDir = join(workDir, 'atlas');
  const coDir = join(workDir, 'co');
  const perDir = join(workDir, 'per');
  mkdirSync(coDir, { recursive: true });
  mkdirSync(perDir, { recursive: true });

  writeFileSync(
    join(coDir, 'session.jsonl'),
    [
      JSON.stringify({
        sessionId: 'co-1',
        cwd: '/srv/pay',
        timestamp: '2026-12-01T10:00:00Z',
        type: 'user',
        message: { role: 'user', content: 'Fix payment idempotency lock in src/pay/lock.ts with sk_test_e2esecret_1234567890' },
      }),
      JSON.stringify({
        sessionId: 'co-1',
        cwd: '/srv/pay',
        timestamp: '2026-12-01T10:02:00Z',
        type: 'assistant',
        message: { role: 'assistant', content: 'Updated src/pay/lock.ts to reject replays cleanly.' },
      }),
      JSON.stringify({
        sessionId: 'co-1',
        cwd: '/srv/pay',
        timestamp: '2026-12-01T11:30:00Z',
        type: 'user',
        message: { role: 'user', content: 'Switch topic: tune footer CSS alignment in web/footer.css' },
      }),
      JSON.stringify({
        sessionId: 'co-1',
        cwd: '/srv/pay',
        timestamp: '2026-12-01T11:32:00Z',
        type: 'assistant',
        message: { role: 'assistant', content: 'Adjusted padding in web/footer.css.' },
      }),
      JSON.stringify({
        sessionId: 'co-1',
        cwd: '/srv/pay',
        timestamp: '2026-12-01T13:00:00Z',
        type: 'user',
        message: { role: 'user', content: 'Back to payment idempotency lock in src/pay/lock.ts for webhook retries.' },
      }),
      JSON.stringify({
        sessionId: 'co-1',
        cwd: '/srv/pay',
        timestamp: '2026-12-01T13:02:00Z',
        type: 'assistant',
        message: { role: 'assistant', content: 'Verified webhook retries inside src/pay/lock.ts.' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  writeFileSync(
    join(perDir, 'personal.md'),
    '# Personal Note\n\n## User\nRemember private Kyoto payment receipt idempotency test.\n\n## Assistant\nSaved.\n',
    'utf8',
  );

  runCliSync(['init', '--atlas', atlasDir, '--no-auto-discover']);
  const imp1 = JSON.parse(runCliSync(['import', coDir, '--atlas', atlasDir, '--account', 'company', '--json']));
  assert.equal(imp1.sessionsInserted, 1);
  runCliSync(['import', perDir, '--atlas', atlasDir, '--account', 'personal']);

  const syncRes = JSON.parse(runCliSync(['sync', '--atlas', atlasDir, '--json']));
  assert.equal(syncRes.sessionsInserted, 0);
  assert.equal(syncRes.sessionsUnchanged, 2);

  const searchRes = JSON.parse(runCliSync(['search', 'idempotency', '--atlas', atlasDir, '--account', 'company', '--json']));
  assert.ok(searchRes.hits.length >= 2);
  assert.equal(searchRes.hits.every((h) => h.accountTag === 'company'), true);

  const stitchRes = JSON.parse(runCliSync(['stitch', 'idempotency webhook lock', '--atlas', atlasDir, '--account', 'company', '--json']));
  assert.ok(stitchRes.totalOmittedChapters >= 1);

  const exportMd = runCliSync(['export', 'idempotency', '--atlas', atlasDir, '--account', 'company']);
  assert.doesNotMatch(exportMd, /sk_test_e2esecret_1234567890/);
  assert.match(exportMd, /\[REDACTED\]/);

  const doc = JSON.parse(runCliSync(['doctor', '--atlas', atlasDir, '--json']));
  assert.equal(doc.ok, true);
  assert.equal(doc.fts5Ok, true);

  // 4. Live stdio MCP subprocess test with --scope company
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, 'mcp', '--atlas', atlasDir, '--scope', 'company'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        assert.equal(code, 0);
        const lines = out.trim().split(/\r?\n/).map((l) => JSON.parse(l));
        assert.equal(lines.length, 3);
        const callText = lines[2].result.content[0].text;
        const callObj = JSON.parse(callText);
        assert.equal(callObj.accountScope, 'company');
        assert.equal(callObj.groups.every((g) => g.accountTag === 'company'), true);
        assert.doesNotMatch(JSON.stringify(callObj.groups), /Kyoto/);
        assert.doesNotMatch(callText, /sk_test_e2esecret_1234567890/);
        assert.match(callText, /company/);
        resolve();
      } catch (e) {
        reject(e);
      }
    });

    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'atlas_stitch_topic', arguments: { query: 'idempotency Kyoto', account: 'personal' } },
      },
    ];
    for (const r of reqs) {
      child.stdin.write(`${JSON.stringify(r)}\n`);
    }
    child.stdin.end();
  });
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

process.stdout.write('chatatlas E2E passed cleanly.\n');
