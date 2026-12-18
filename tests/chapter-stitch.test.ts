import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stitchWithAtlas } from '../src/atlas.js';
import { formatHandoffMarkdown, segmentSessionIntoChapters } from '../src/chapter.js';
import { AtlasDb } from '../src/db.js';
import { finalizeSession } from '../src/parsers/common.js';

test('segments A -> B -> C -> A thread cleanly and folds B/C during stitch', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chatatlas-stitch-'));
  try {
    const db = new AtlasDb(root);
    const t0 = Date.parse('2026-12-05T08:00:00Z');
    const mk = (min: number, role: 'user' | 'assistant', content: string) => ({
      role,
      content,
      timestamp: new Date(t0 + min * 60_000).toISOString(),
    });

    const session = finalizeSession({
      sourceType: 'claude-code',
      accountTag: 'company',
      externalId: 'abca-1',
      workspaceCwd: '/repo/core',
      sourcePath: 'abca-1.jsonl',
      turns: [
        mk(0, 'user', 'Implement OAuth webhook replay lock in src/auth/webhook.ts'),
        mk(2, 'assistant', 'Added SHA-256 HMAC check in src/auth/webhook.ts'),
        mk(4, 'user', 'Ensure duplicate webhook nonce returns HTTP 409'),
        mk(6, 'assistant', 'Added 409 nonce guard in src/auth/webhook.ts'),
        // Topic B after 45m gap + different CSS anchor
        mk(55, 'user', 'Switch task: tune gradient button padding in ui/styles.css'),
        mk(57, 'assistant', 'Updated padding variables in ui/styles.css'),
        mk(59, 'user', 'Check mobile flexbox wrap inside ui/styles.css'),
        mk(61, 'assistant', 'Flexbox wrap verified in ui/styles.css'),
        // Topic C after another 45m gap + Python invoice anchor
        mk(110, 'user', 'Unrelated task: fix CSV rounding in scripts/invoice.py'),
        mk(112, 'assistant', 'Applied Decimal ROUND_HALF_UP in scripts/invoice.py'),
        mk(114, 'user', 'Verify CSV tax totals sum accurately'),
        mk(116, 'assistant', 'Tax summary balanced cleanly in scripts/invoice.py'),
        // Back to Topic A!
        mk(165, 'user', 'Resume OAuth webhook replay lock in src/auth/webhook.ts for secret rollover'),
        mk(167, 'assistant', 'Supported dual HMAC secret rotation in src/auth/webhook.ts'),
      ],
    });
    assert.ok(session);
    const chapters = segmentSessionIntoChapters(session);
    assert.equal(chapters.length, 4, `expected 4 chapters (A, B, C, A), got ${chapters.length}`);

    db.upsertSession(session, chapters);
    db.close();

    const timeline = await stitchWithAtlas({
      atlasDir: root,
      options: { query: 'OAuth webhook replay lock', account: 'company' },
    });

    assert.equal(timeline.totalGroups, 1);
    assert.equal(timeline.totalSegments, 2);
    assert.equal(timeline.totalOmittedChapters, 2);
    assert.equal(timeline.groups[0]?.segments[0]?.chapterIndex, 0);
    assert.equal(timeline.groups[0]?.segments[1]?.chapterIndex, 3);
    assert.deepEqual(timeline.groups[0]?.segments[1]?.omittedBefore?.omittedChapterRange, [1, 2]);

    const md = formatHandoffMarkdown(timeline);
    assert.match(md, /Omitted 8 unrelated turn\(s\) in chapters 1\.\.2/);
    assert.doesNotMatch(md, /flexbox wrap/);
    assert.doesNotMatch(md, /Decimal ROUND_HALF_UP/);
    assert.doesNotMatch(md, /Tax summary balanced/);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('splits fast 1-2 min gap A -> B -> C (2 turns) -> A thread without file paths and indexes 200 turns quickly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chatatlas-fast-stitch-'));
  try {
    const t0 = Date.parse('2026-12-16T10:00:00Z');
    const mk = (m: number, role: 'user' | 'assistant', content: string) => ({
      role,
      content,
      timestamp: new Date(t0 + m * 60_000).toISOString(),
    });

    const fastSession = finalizeSession({
      sourceType: 'chatgpt-export',
      accountTag: 'company',
      externalId: 'fast-abca-1',
      sourcePath: 'conversations.json',
      turns: [
        mk(0, 'user', 'How do I prevent accidental push to my personal GitHub account inside a company folder?'),
        mk(1, 'assistant', 'Use conditional includeIf gitdir rules with a scoped credential helper locked to the company org.'),
        mk(2, 'user', 'What if a repo tries pushing to my personal username from inside that folder?'),
        mk(3, 'assistant', 'Make the credential helper fail closed for non-company repositories.'),
        mk(4, 'user', 'Quick side question: how should I cook crispy roast pork belly in an air fryer?'),
        mk(5, 'assistant', 'Dry the skin overnight with salt and baking soda, roast at 180C, then crisp at 200C.'),
        mk(6, 'user', 'Should I wrap the bottom in foil so the meat stays juicy?'),
        mk(7, 'assistant', 'Yes, a foil boat keeps moisture in while leaving the top skin dry.'),
        mk(8, 'user', 'Also explain how tourist consumption tax refunds work for cameras in Tokyo.'),
        mk(9, 'assistant', 'Present your passport at tax-free counters for qualifying purchases over five thousand yen.'),
        mk(10, 'user', 'Back to my GitHub credential isolation setup: what about gh CLI and wrangler defaults?'),
        mk(11, 'assistant', 'Load process-level API tokens from your vault so gh CLI and wrangler never reuse personal logins.'),
      ],
    });
    assert.ok(fastSession);
    const fastChapters = segmentSessionIntoChapters(fastSession);
    assert.equal(fastChapters.length, 4, `expected 4 chapters, got ${fastChapters.length}`);
    assert.deepEqual(
      fastChapters.map((c) => c.transitionKind),
      ['start', 'jump', 'jump', 'return'],
    );
    assert.equal(fastChapters[3]?.revisitsChapterIndex, 0);
    assert.ok((fastChapters[3]?.transitionCue ?? '').length > 0);

    const db = new AtlasDb(root);
    db.upsertSession(fastSession, fastChapters);

    // Also verify 200-turn latency stays fast
    const bigTurns: Array<{ role: 'user' | 'assistant'; content: string; timestamp: string }> = [];
    for (let i = 0; i < 200; i += 1) {
      const topic =
        i % 40 < 10
          ? 'kubernetes ingress tls certificate renewal'
          : i % 40 < 20
            ? 'postgres vacuum autovacuum dead tuples bloat'
            : i % 40 < 30
              ? 'react hydration mismatch server client rendering'
              : 'stripe webhook idempotency key 409 conflict handler';
      bigTurns.push(mk(i * 2, i % 2 === 0 ? 'user' : 'assistant', `Turn ${i}: ${topic}`));
    }
    const startMs = performance.now();
    const bigSess = finalizeSession({
      sourceType: 'claude-code',
      accountTag: 'company',
      externalId: 'big-200',
      sourcePath: 'big.jsonl',
      turns: bigTurns,
    });
    assert.ok(bigSess);
    const bigChapters = segmentSessionIntoChapters(bigSess);
    db.upsertSession(bigSess, bigChapters);
    const elapsedMs = performance.now() - startMs;
    assert.ok(elapsedMs < 500, `200-turn segmentation + indexing took too long: ${elapsedMs.toFixed(1)}ms`);

    // Topic switch via structural file change + cue splits cleanly into 2 chapters
    const mixedSess = finalizeSession({
      sourceType: 'antigravity',
      accountTag: 'company',
      externalId: 'zh-switch-1',
      sourcePath: 'zh.jsonl',
      turns: [
        mk(0, 'user', 'Prevent company GitHub repo push leakage using .gitconfig includeIf folder isolation rules'),
        mk(1, 'assistant', 'Configured .gitconfig includeIf folder isolation rules and verified dry-run.'),
        mk(2, 'user', 'Switch task: check package.json and publish cassette-guard tarball with dual-OS CI'),
        mk(3, 'assistant', 'Published cassette-guard package cleanly.'),
      ],
    });
    assert.ok(mixedSess);
    const mixedChapters = segmentSessionIntoChapters(mixedSess);
    assert.equal(mixedChapters.length, 2, `expected 2 chapters on topic switch, got ${mixedChapters.length}`);
    db.close();

    const tl = await stitchWithAtlas({
      atlasDir: root,
      options: { query: 'GitHub personal credential isolation wrangler', account: 'company' },
    });
    const fastGrp = tl.groups.find((g) => g.sessionTitle.includes('accidental push'));
    assert.ok(fastGrp);
    assert.equal(fastGrp.segments.length, 2);
    assert.equal(fastGrp.segments[0]?.chapterIndex, 0);
    assert.equal(fastGrp.segments[1]?.chapterIndex, 3);
    assert.deepEqual(fastGrp.segments[1]?.omittedBefore?.omittedChapterRange, [1, 2]);
    assert.equal(fastGrp.segments[1]?.omittedBefore?.omittedTurnCount, 6);

    // Explicit gradual evolution test: A -> evolved B -> evolved C
    const evoSession = finalizeSession({
      sourceType: 'antigravity',
      accountTag: 'company',
      externalId: 'evo-1',
      sourcePath: 'evo-1.jsonl',
      turns: [
        mk(0, 'user', 'Prevent personal GitHub account push inside company folder using .gitconfig includeIf rules'),
        mk(1, 'assistant', 'Configured .gitconfig includeIf rules for company GitHub folder isolation.'),
        mk(2, 'user', 'Notice GitHub account chats are scattered; let us build a local SQLite search atlas in src/db.ts'),
        mk(3, 'assistant', 'Built a local SQLite search database in src/db.ts indexing multi-account chats.'),
        mk(4, 'user', 'Expose the SQLite search chapters via a stdio MCP server inside src/mcp.ts'),
        mk(5, 'assistant', 'Added stdio MCP server in src/mcp.ts querying SQLite search chapters safely.'),
      ],
    });
    assert.ok(evoSession);
    const evoChapters = segmentSessionIntoChapters(evoSession);
    assert.equal(evoChapters.length, 3, `expected 3 evolved chapters, got ${evoChapters.length}`);
    assert.deepEqual(
      evoChapters.map((c) => c.transitionKind),
      ['start', 'evolved', 'evolved'],
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
