import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { importTargetIntoAtlas, initAtlas } from '../src/atlas.js';
import { AtlasDb } from '../src/db.js';
import { collectSessionsFromTarget } from '../src/parsers/index.js';
import { readZipEntries } from '../src/zip.js';

function buildMinimalZip(entries: Array<{ name: string; content: string; deflate?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const rawBuf = Buffer.from(e.content, 'utf8');
    const compBuf = e.deflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = e.deflate ? 8 : 0;

    const loc = Buffer.alloc(30 + nameBuf.length);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(method, 8);
    loc.writeUInt32LE(compBuf.length, 18);
    loc.writeUInt32LE(rawBuf.length, 22);
    loc.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(loc, 30);

    localParts.push(loc, compBuf);

    const cen = Buffer.alloc(46 + nameBuf.length);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(compBuf.length, 20);
    cen.writeUInt32LE(rawBuf.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    nameBuf.copy(cen, 46);
    centralParts.push(cen);

    offset += loc.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('parses all supported agent & web export formats + ZIP + Cursor sqlite', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chatatlas-parsers-'));
  try {
    const atlasDir = join(root, 'atlas');
    const srcDir = join(root, 'sources');
    const agDir = join(srcDir, 'antigravity', 'conv-123');
    mkdirSync(agDir, { recursive: true });
    initAtlas({ atlasDir, autoDiscover: false });

    // 1. claude-code
    writeFileSync(
      join(srcDir, 'claude.jsonl'),
      [
        JSON.stringify({ sessionId: 'cc-1', cwd: '/repo/a', timestamp: '2026-12-01T10:00:00Z', type: 'user', message: { role: 'user', content: 'Audit lockfile' } }),
        JSON.stringify({ sessionId: 'cc-1', cwd: '/repo/a', timestamp: '2026-12-01T10:01:00Z', type: 'assistant', message: { role: 'assistant', content: 'Audited cleanly.' } }),
      ].join('\n'),
    );

    // 2. codex-cli
    writeFileSync(
      join(srcDir, 'rollout-1.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-1', cwd: '/repo/b' }, timestamp: '2026-12-02T10:00:00Z' }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: 'Optimize SQL query' }] }, timestamp: '2026-12-02T10:01:00Z' }),
        JSON.stringify({ type: 'response_item', payload: { role: 'assistant', content: [{ type: 'output_text', text: 'Added composite index.' }] }, timestamp: '2026-12-02T10:02:00Z' }),
      ].join('\n'),
    );

    // 3. antigravity
    writeFileSync(
      join(agDir, 'transcript.jsonl'),
      [
        JSON.stringify({ role: 'user', workspace: '/repo/ag', timestamp: '2026-12-03T10:00:00Z', parts: [{ text: 'Check Cloudflare headers' }] }),
        JSON.stringify({ role: 'assistant', timestamp: '2026-12-03T10:01:00Z', content: 'CSP and X-Frame-Options verified.' }),
      ].join('\n'),
    );

    // 4. cursor SQLite state.vscdb
    const cursorDbPath = join(srcDir, 'state.vscdb');
    const cdb = new DatabaseSync(cursorDbPath);
    cdb.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
    cdb.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
      'workbench.panel.aichat.view.aichat.chatdata',
      JSON.stringify({
        tabs: [
          {
            tabId: 'cursor-tab-1',
            chatTitle: 'Cursor SQL refactor',
            bubbles: [
              { type: 1, text: 'Refactor user query' },
              { type: 2, text: 'Done refactoring.' },
            ],
          },
        ],
      }),
    );
    cdb.close();

    // 5. chatgpt-export inside deflated ZIP
    const chatGptJson = JSON.stringify([
      {
        id: 'cgpt-zip-1',
        title: 'Docker build caching',
        create_time: 1796000000,
        current_node: 'm2',
        mapping: {
          m1: { id: 'm1', parent: null, message: { author: { role: 'user' }, create_time: 1796000000, content: { parts: ['Speed up Docker layer cache'] } } },
          m2: { id: 'm2', parent: 'm1', message: { author: { role: 'assistant' }, create_time: 1796000020, content: { parts: ['Use BuildKit mount cache'] } } },
        },
      },
    ]);
    writeFileSync(join(srcDir, 'chatgpt-export.zip'), buildMinimalZip([{ name: 'conversations.json', content: chatGptJson, deflate: true }]));

    // 6. claude-export
    writeFileSync(
      join(srcDir, 'claude-export.json'),
      JSON.stringify([{ uuid: 'cl-web-1', name: 'Claude web thread', chat_messages: [{ sender: 'human', text: 'Explain FTS5 BM25' }, { sender: 'assistant', text: 'Lower score is better match.' }] }]),
    );

    // 7. gemini-takeout (HTML)
    writeFileSync(
      join(srcDir, 'gemini-activity.html'),
      '<html><body><p>Prompted: Summarize tax rules</p><p>Gemini: Keep quarterly ledger receipts.</p></body></html>',
    );

    // 8. grok-export
    writeFileSync(
      join(srcDir, 'grok-export.json'),
      JSON.stringify({ conversations: [{ conversation: { id: 'grok-1', title: 'Grok latency review' }, responses: [{ sender: 'human', message: 'Measure cold starts' }, { sender: 'assistant', message: 'Cold start 42ms.' }] }] }),
    );

    // 9. markdown-dir & jsonl-generic
    writeFileSync(join(srcDir, 'notes.md'), '# Markdown Chat\n\n## User\nDraft release checklist\n\n## Assistant\nChecklist drafted.\n');
    writeFileSync(join(srcDir, 'generic.jsonl'), JSON.stringify({ role: 'user', content: 'Ping generic log' }) + '\n');

    const collected = collectSessionsFromTarget({ targetPath: srcDir, accountTag: 'work' });
    const types = new Set(collected.sessions.map((s) => s.sourceType));
    for (const expected of [
      'claude-code',
      'codex-cli',
      'antigravity',
      'cursor',
      'chatgpt-export',
      'claude-export',
      'gemini-takeout',
      'grok-export',
      'markdown-dir',
      'jsonl-generic',
    ] as const) {
      assert.ok(types.has(expected), `missing source type: ${expected}`);
    }

    const first = await importTargetIntoAtlas({ atlasDir, targetPath: srcDir, accountTag: 'work' });
    assert.equal(first.sessionsInserted, 10);

    // Idempotent re-import produces 0 inserts & 10 unchanged
    const second = await importTargetIntoAtlas({ atlasDir, targetPath: srcDir, accountTag: 'work' });
    assert.equal(second.sessionsInserted, 0);
    assert.equal(second.sessionsUnchanged, 10);

    // Incremental growth updates only the grown session
    writeFileSync(
      join(srcDir, 'generic.jsonl'),
      JSON.stringify({ role: 'user', content: 'Ping generic log' }) + '\n' +
        JSON.stringify({ role: 'assistant', content: 'Pong updated turn!' }) + '\n',
    );
    const third = await importTargetIntoAtlas({ atlasDir, targetPath: srcDir, accountTag: 'work' });
    assert.equal(third.sessionsUpdated, 1);
    assert.equal(third.sessionsUnchanged, 9);

    const db = new AtlasDb(atlasDir);
    assert.equal(db.getStats('work').totalSessions, 10);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('zip reader rejects zip-slip traversal paths', () => {
  const evilZip = buildMinimalZip([{ name: '../../etc/passwd', content: 'bad', deflate: false }]);
  assert.throws(() => readZipEntries(evilZip), /Unsafe ZIP entry path rejected/);
});

test('auto-detects and parses real Antigravity transcript schema with source/type fields and nested logs path', () => {
  const root = mkdtempSync(join(tmpdir(), 'chatatlas-ag-schema-'));
  try {
    const convId = '49fd85e7-demo-conv-0001';
    const logDir = join(root, convId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          created_at: '2026-12-17T01:00:00Z',
          content: 'Internal checkpoint payload that should be skipped',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'COMPLETED',
          created_at: '2026-12-17T01:01:00Z',
          content: 'Check why webhook verification failed on staging',
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-17T01:01:05Z',
          tool_calls: [{ name: 'run_command' }],
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-17T01:01:20Z',
          content: 'Verified HMAC timestamp tolerance fixed the staging failure.',
        }),
      ].join('\n'),
      'utf8',
    );

    const collected = collectSessionsFromTarget({ targetPath: root, accountTag: 'company' });
    assert.equal(collected.sessions.length, 1);
    const sess = collected.sessions[0];
    assert.ok(sess);
    assert.equal(sess.sourceType, 'antigravity');
    assert.equal(sess.externalId, convId);
    assert.equal(sess.turns.length, 2);
    assert.equal(sess.turns[0]?.role, 'user');
    assert.equal(sess.turns[1]?.role, 'assistant');
    assert.doesNotMatch(sess.turns.map((t) => t.content).join('\n'), /Internal checkpoint/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
