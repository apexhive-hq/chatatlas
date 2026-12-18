import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { searchWithAtlas } from '../src/atlas.js';
import { segmentSessionIntoChapters } from '../src/chapter.js';
import { AtlasDb } from '../src/db.js';
import { embedTexts } from '../src/local-llm.js';
import { finalizeSession } from '../src/parsers/common.js';
import { buildTolerantFtsQuery } from '../src/tokenize.js';

test('tolerant fuzzy search handles punctuation, partial clues, CJK, and filters', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chatatlas-fuzzy-'));
  try {
    // Verify FTS5 query sanitizer never fails on arbitrary punctuation/operators
    const noisy = buildTolerantFtsQuery('AND "foo-bar": (test*) NOT something?!');
    assert.ok(noisy.ftsQuery.includes('"foo-bar"'));
    assert.ok(!noisy.ftsQuery.includes('*'));

    const db = new AtlasDb(root);
    const s1 = finalizeSession({
      sourceType: 'codex-cli',
      accountTag: 'company',
      externalId: 'cjk-1',
      workspaceCwd: '/work/burnguard',
      sourcePath: 'cjk-1.jsonl',
      turns: [
        { role: 'user', content: '討論過一個本機 AI 燒錢斷路器 circuit breaker 429 保護機制', timestamp: '2026-12-08T09:00:00Z' },
        { role: 'assistant', content: '當偵測到連續迴圈時會即刻返回 HTTP 429 截停支出。', timestamp: '2026-12-08T09:02:00Z' },
      ],
    });
    const s2 = finalizeSession({
      sourceType: 'claude-code',
      accountTag: 'personal',
      externalId: 'per-1',
      workspaceCwd: '/home/hobby',
      sourcePath: 'per-1.jsonl',
      turns: [
        { role: 'user', content: 'Weekend circuit board soldering notes for keyboard', timestamp: '2026-12-10T09:00:00Z' },
        { role: 'assistant', content: 'Use 63/37 lead solder at 330C.', timestamp: '2026-12-10T09:02:00Z' },
      ],
    });
    assert.ok(s1 && s2);
    db.upsertSession(s1, segmentSessionIntoChapters(s1));
    db.upsertSession(s2, segmentSessionIntoChapters(s2));
    db.close();

    // 1. Vague partial clue matching only 2 words out of a messy prompt
    const vagueHits = await searchWithAtlas({
      atlasDir: root,
      options: { query: '唔記得係咪叫 防火牆 定 斷路器 429 嘅嘢' },
    });
    assert.ok(vagueHits.length >= 1);
    assert.equal(vagueHits[0]?.accountTag, 'company');

    // 2. Date + account + source filters work without ambiguity
    const filtered = await searchWithAtlas({
      atlasDir: root,
      options: { query: 'circuit', account: 'company', since: '2026-12-01', until: '2026-12-09' },
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.sourceType, 'codex-cli');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('hybrid RRF ranks semantically aligned chapter via loopback mock embedding endpoint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chatatlas-embed-'));
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input: string[] };
    const embeddings = body.input.map((txt) =>
      txt.toLowerCase().includes('spend') || txt.toLowerCase().includes('fuse') ? [0.99, 0.05] : [0.05, 0.99],
    );
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ embeddings }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const db = new AtlasDb(root);
    const sA = finalizeSession({
      sourceType: 'claude-code',
      accountTag: 'company',
      externalId: 'emb-1',
      sourcePath: 'emb-1.jsonl',
      turns: [
        { role: 'user', content: 'Prevent runaway API spend bills using local tripwire.', timestamp: '2026-12-01T00:00:00Z' },
        { role: 'assistant', content: 'Configured spend cap.', timestamp: '2026-12-01T00:01:00Z' },
      ],
    });
    const sB = finalizeSession({
      sourceType: 'claude-code',
      accountTag: 'company',
      externalId: 'emb-2',
      sourcePath: 'emb-2.jsonl',
      turns: [
        { role: 'user', content: 'Bake chocolate brownies with sea salt.', timestamp: '2026-12-02T00:00:00Z' },
        { role: 'assistant', content: 'Bake at 175C for 22 minutes.', timestamp: '2026-12-02T00:01:00Z' },
      ],
    });
    assert.ok(sA && sB);
    const chA = segmentSessionIntoChapters(sA);
    const chB = segmentSessionIntoChapters(sB);
    const vecs = await embedTexts([`${chA[0]?.title}`, `${chB[0]?.title}`], {
      provider: 'ollama',
      endpoint: `http://127.0.0.1:${port}`,
      embedModel: 'mock-embed',
    });
    if (chA[0] && vecs[0]) chA[0].embedding = vecs[0];
    if (chB[0] && vecs[1]) chB[0].embedding = vecs[1];
    db.upsertSession(sA, chA);
    db.upsertSession(sB, chB);
    db.close();

    // Query shares zero literal words with "spend" ("billing fuse"), yet semantic embedding recovers emb-1!
    const hits = await searchWithAtlas({
      atlasDir: root,
      options: { query: 'billing fuse', account: 'company' },
      modelConfig: { provider: 'ollama', endpoint: `http://127.0.0.1:${port}`, embedModel: 'mock-embed' },
    });
    assert.ok(hits.length >= 1);
    assert.match(hits[0]?.chapterTitle ?? '', /runaway API spend/i);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
