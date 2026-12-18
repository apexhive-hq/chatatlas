import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatHandoffMarkdown } from './chapter.js';
import { importTargetIntoAtlas, initAtlas, searchWithAtlas, stitchWithAtlas } from './atlas.js';
import { AtlasDb } from './db.js';
import type { StitchedTimeline, SyncSummary } from './types.js';

export const DEMO_SYNTHETIC_SECRET = 'sk_test_atlasdemo_998877665544332211';
export const DEMO_PERSONAL_SECRET = 'ghp_PersonalDemoToken1122334455667788';

export interface DemoRunResult {
  ok: boolean;
  syncFirst: SyncSummary;
  syncSecond: SyncSummary;
  fuzzyHitsCount: number;
  stitchedOmittedChapters: number;
  stitchedSegments: number;
  transitionKinds: string[];
  hasReturnTransition: boolean;
  scopeBlockedPersonal: boolean;
  secretRedactedInDefault: boolean;
  secretRestoredWithReveal: boolean;
  handoffPreview: string;
  timeline: StitchedTimeline;
}

export async function runDemoWalkthrough(): Promise<DemoRunResult> {
  const workDir = mkdtempSync(join(tmpdir(), 'chatatlas-demo-'));
  try {
    const atlasDir = join(workDir, 'atlas');
    const fixturesDir = join(workDir, 'fixtures');
    const companyDir = join(fixturesDir, 'company-claude');
    const companyAntigravityDir = join(fixturesDir, 'company-antigravity', 'conv-oauth-followup');
    const personalDir = join(fixturesDir, 'personal-chatgpt');

    mkdirSync(companyDir, { recursive: true });
    mkdirSync(companyAntigravityDir, { recursive: true });
    mkdirSync(personalDir, { recursive: true });

    initAtlas({ atlasDir, autoDiscover: false });

    // 1. Interleaved A -> B -> C -> A synthetic Claude Code mega-thread (company account)
    const t0 = new Date('2026-12-10T09:00:00Z').getTime();
    const mkLine = (minOffset: number, type: 'user' | 'assistant', text: string) =>
      JSON.stringify({
        sessionId: 'sess-mega-abca',
        cwd: '/workspace/checkout-service',
        timestamp: new Date(t0 + minOffset * 60_000).toISOString(),
        type,
        message: { role: type, content: text },
      });

    const megaLines = [
      // Chapter 0: Topic A (OAuth webhook signature & replay lock)
      mkLine(0, 'user', 'Implement HMAC webhook signature verification in src/auth/webhook.ts with replay nonce lock.'),
      mkLine(2, 'assistant', 'Added SHA-256 HMAC verification and timestamp window checks in src/auth/webhook.ts.'),
      mkLine(4, 'user', 'Also reject duplicate webhook delivery IDs in src/auth/replay-store.ts with HTTP 409.'),
      mkLine(6, 'assistant', 'Updated src/auth/replay-store.ts so replayed webhook events fail closed with 409.'),
      // Chapter 1: Topic B (Marketing CSS layout — 45 min later, different file)
      mkLine(52, 'user', 'Switch gears: adjust hero gradient spacing and card shadows inside web/styles/landing.css.'),
      mkLine(55, 'assistant', 'Updated CSS grid gap and backdrop blur tokens in web/styles/landing.css.'),
      mkLine(58, 'user', 'Tweak mobile navbar breakpoints inside web/styles/landing.css as well.'),
      mkLine(60, 'assistant', 'Aligned 768px breakpoints inside web/styles/landing.css.'),
      // Chapter 2: Topic C (Quarterly CSV invoice rounding — 45 min later, different file)
      mkLine(105, 'user', 'New task: fix decimal rounding mismatch in billing/invoice-export.py for CSV tax totals.'),
      mkLine(108, 'assistant', 'Switched billing/invoice-export.py to Decimal ROUND_HALF_UP for line totals.'),
      mkLine(110, 'user', 'Confirm CSV tax summary reconciles cleanly across multi-currency rows.'),
      mkLine(112, 'assistant', 'Verified billing/invoice-export.py CSV totals reconcile to zero cents drift.'),
      // Chapter 3: Topic A resumed! (45 min later + synthetic secret)
      mkLine(158, 'user', `Back to src/auth/webhook.ts: rotation failed in staging with ${DEMO_SYNTHETIC_SECRET} for OAuth webhook replay tests.`),
      mkLine(160, 'assistant', 'Rotate the HMAC webhook secret header order in src/auth/webhook.ts and allow dual-key window during rollover.'),
    ];
    writeFileSync(join(companyDir, 'sess-mega-abca.jsonl'), `${megaLines.join('\n')}\n`, 'utf8');

    // 2. Cross-platform continuation in Antigravity (still Topic A, same company account)
    const agLines = [
      JSON.stringify({
        role: 'user',
        workspace: '/workspace/checkout-service',
        timestamp: '2026-12-11T14:00:00Z',
        content: 'Follow-up on webhook HMAC replay protection tests in src/auth/webhook.ts before v1 release.',
      }),
      JSON.stringify({
        role: 'assistant',
        workspace: '/workspace/checkout-service',
        timestamp: '2026-12-11T14:03:00Z',
        content: 'Added cross-timezone replay nonce tests and verified 409 conflict path in src/auth/webhook.ts.',
      }),
    ];
    writeFileSync(join(companyAntigravityDir, 'transcript.jsonl'), `${agLines.join('\n')}\n`, 'utf8');

    // 3. Separate PERSONAL ChatGPT export (must stay strictly isolated from company scope!)
    const chatGptPayload = [
      {
        id: 'chatgpt-personal-1',
        title: 'Weekend Kyoto itinerary & webhook hotel receipt',
        create_time: 1796900000,
        current_node: 'n2',
        mapping: {
          n1: {
            id: 'n1',
            parent: null,
            message: {
              author: { role: 'user' },
              create_time: 1796900000,
              content: { parts: [`Save my personal trip booking webhook token ${DEMO_PERSONAL_SECRET} for Kyoto ryokan.`] },
            },
          },
          n2: {
            id: 'n2',
            parent: 'n1',
            message: {
              author: { role: 'assistant' },
              create_time: 1796900060,
              content: { parts: ['Noted your Kyoto hotel confirmation itinerary and check-in reminder.'] },
            },
          },
        },
      },
    ];
    writeFileSync(join(personalDir, 'conversations.json'), JSON.stringify(chatGptPayload, null, 2), 'utf8');

    const s1 = await importTargetIntoAtlas({
      atlasDir,
      targetPath: companyDir,
      accountTag: 'company',
      explicitSource: 'claude-code',
    });
    const s2 = await importTargetIntoAtlas({
      atlasDir,
      targetPath: companyAntigravityDir,
      accountTag: 'company',
      explicitSource: 'antigravity',
    });
    const s3 = await importTargetIntoAtlas({
      atlasDir,
      targetPath: personalDir,
      accountTag: 'personal',
      explicitSource: 'chatgpt-export',
    });

    const syncFirst: SyncSummary = {
      filesScanned: s1.filesScanned + s2.filesScanned + s3.filesScanned,
      filesSkipped: s1.filesSkipped + s2.filesSkipped + s3.filesSkipped,
      sessionsInserted: s1.sessionsInserted + s2.sessionsInserted + s3.sessionsInserted,
      sessionsUpdated: s1.sessionsUpdated + s2.sessionsUpdated + s3.sessionsUpdated,
      sessionsUnchanged: s1.sessionsUnchanged + s2.sessionsUnchanged + s3.sessionsUnchanged,
      chaptersIndexed: s1.chaptersIndexed + s2.chaptersIndexed + s3.chaptersIndexed,
      turnsIndexed: s1.turnsIndexed + s2.turnsIndexed + s3.turnsIndexed,
      warnings: [],
    };

    // Re-import companyDir to verify fingerprint dedup leaves zero duplicate rows
    const syncSecond = await importTargetIntoAtlas({
      atlasDir,
      targetPath: companyDir,
      accountTag: 'company',
      explicitSource: 'claude-code',
    });

    // Fuzzy partial-clue query scoped strictly to company
    const fuzzyHits = await searchWithAtlas({
      atlasDir,
      options: {
        query: 'forgotten webhook replay secret rotation something',
        account: 'company',
        revealSecrets: false,
      },
    });

    const timeline = await stitchWithAtlas({
      atlasDir,
      options: {
        query: 'webhook replay HMAC rotation',
        account: 'company',
        revealSecrets: false,
      },
    });

    const revealedDb = new AtlasDb(atlasDir);
    let secretRestoredWithReveal = false;
    let secretRedactedInDefault = false;
    let transitionKinds: string[] = [];
    let hasReturnTransition = false;
    try {
      const firstGroup = timeline.groups[0];
      if (firstGroup) {
        const chaps = revealedDb.getSessionChapters(firstGroup.sessionId);
        transitionKinds = chaps.map((c) => c.transitionKind);
        hasReturnTransition = chaps.some((c) => c.transitionKind === 'return');
        const redactedWin = revealedDb.getTurnWindow(firstGroup.sessionId, 12, 13, false);
        const rawWin = revealedDb.getTurnWindow(firstGroup.sessionId, 12, 13, true);
        secretRedactedInDefault = redactedWin.some(
          (t) => t.hasSecrets && !t.content.includes(DEMO_SYNTHETIC_SECRET) && t.content.includes('[REDACTED]'),
        );
        secretRestoredWithReveal = rawWin.some((t) => t.content.includes(DEMO_SYNTHETIC_SECRET));
      }
    } finally {
      revealedDb.close();
    }

    const handoffPreview = formatHandoffMarkdown(timeline);
    const scopeBlockedPersonal =
      timeline.groups.every((g) => g.accountTag === 'company') &&
      !handoffPreview.includes('Kyoto') &&
      !handoffPreview.includes(DEMO_PERSONAL_SECRET);

    const ok =
      syncFirst.sessionsInserted === 3 &&
      syncSecond.sessionsInserted === 0 &&
      syncSecond.sessionsUnchanged === 1 &&
      fuzzyHits.length > 0 &&
      timeline.totalOmittedChapters >= 2 &&
      timeline.totalSegments >= 2 &&
      hasReturnTransition &&
      scopeBlockedPersonal &&
      secretRedactedInDefault &&
      secretRestoredWithReveal;

    return {
      ok,
      syncFirst,
      syncSecond,
      fuzzyHitsCount: fuzzyHits.length,
      stitchedOmittedChapters: timeline.totalOmittedChapters,
      stitchedSegments: timeline.totalSegments,
      transitionKinds,
      hasReturnTransition,
      scopeBlockedPersonal,
      secretRedactedInDefault,
      secretRestoredWithReveal,
      handoffPreview,
      timeline,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
