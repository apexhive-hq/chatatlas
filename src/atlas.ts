import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildStitchedTimeline, segmentSessionIntoChapters, type StitchSessionContext } from './chapter.js';
import { PACKAGE_VERSION, resolveAtlasDir } from './constants.js';
import { AtlasDb } from './db.js';
import { askLocalModel, checkModelEndpoint, embedTexts } from './local-llm.js';
import { collectSessionsFromTarget } from './parsers/index.js';
import { redactText } from './redact.js';
import type {
  ChapterHit,
  LocalModelConfig,
  SearchOptions,
  SourceType,
  StitchedTimeline,
  SyncSummary,
} from './types.js';

export function discoverLocalAgentPaths(): Array<{
  sourceType: SourceType;
  accountTag: string;
  rootPath: string;
}> {
  const home = homedir();
  const candidates: Array<{ sourceType: SourceType; accountTag: string; rootPath: string }> = [
    { sourceType: 'claude-code', accountTag: 'local-default', rootPath: join(home, '.claude', 'projects') },
    { sourceType: 'codex-cli', accountTag: 'local-default', rootPath: join(home, '.codex', 'sessions') },
    {
      sourceType: 'antigravity',
      accountTag: 'local-default',
      rootPath: join(home, '.gemini', 'antigravity', 'brain'),
    },
    {
      sourceType: 'cursor',
      accountTag: 'local-default',
      rootPath: join(home, 'AppData', 'Roaming', 'Cursor', 'User', 'workspaceStorage'),
    },
    {
      sourceType: 'cursor',
      accountTag: 'local-default',
      rootPath: join(home, 'Library', 'Application Support', 'Cursor', 'User', 'workspaceStorage'),
    },
    {
      sourceType: 'cursor',
      accountTag: 'local-default',
      rootPath: join(home, '.config', 'Cursor', 'User', 'workspaceStorage'),
    },
  ];
  return candidates.filter((c) => existsSync(c.rootPath));
}

export function initAtlas(params: {
  atlasDir?: string;
  autoDiscover?: boolean;
}): { atlasDir: string; dbPath: string; discovered: number; sourcesCount: number } {
  const dir = resolveAtlasDir(params.atlasDir);
  mkdirSync(dir, { recursive: true });
  const exportsRoot = join(dir, 'exports');
  mkdirSync(exportsRoot, { recursive: true });

  const readmeHintPath = join(exportsRoot, 'README.txt');
  if (!existsSync(readmeHintPath)) {
    writeFileSync(
      readmeHintPath,
      'Create per-account folders here (e.g. personal/, company/) and run: chatatlas import <folder> --account <tag>\n',
      'utf8',
    );
  }

  const db = new AtlasDb(dir);
  try {
    let discovered = 0;
    if (params.autoDiscover !== false) {
      for (const found of discoverLocalAgentPaths()) {
        db.registerSource({
          sourceType: found.sourceType,
          accountTag: found.accountTag,
          rootPath: found.rootPath,
          autoDiscovered: true,
        });
        discovered += 1;
      }
    }
    const sourcesCount = db.listSources().length;
    return { atlasDir: dir, dbPath: db.dbPath, discovered, sourcesCount };
  } finally {
    db.close();
  }
}

export async function importTargetIntoAtlas(params: {
  atlasDir?: string;
  targetPath: string;
  accountTag: string;
  explicitSource?: SourceType;
  registerSource?: boolean;
  modelConfig?: LocalModelConfig;
}): Promise<SyncSummary> {
  const dir = resolveAtlasDir(params.atlasDir);
  const absTarget = resolve(params.targetPath);
  const db = new AtlasDb(dir);

  try {
    const collected = collectSessionsFromTarget({
      targetPath: absTarget,
      accountTag: params.accountTag,
      explicitSource: params.explicitSource,
    });

    const summary: SyncSummary = {
      filesScanned: collected.filesScanned,
      filesSkipped: collected.filesSkipped,
      sessionsInserted: 0,
      sessionsUpdated: 0,
      sessionsUnchanged: 0,
      chaptersIndexed: 0,
      turnsIndexed: 0,
      warnings: [...collected.warnings],
    };

    const inferredSourceType: SourceType =
      params.explicitSource ?? collected.sessions[0]?.sourceType ?? 'jsonl-generic';

    if (params.registerSource !== false) {
      const rec = db.registerSource({
        sourceType: inferredSourceType,
        accountTag: params.accountTag,
        rootPath: absTarget,
        autoDiscovered: false,
      });
      db.markSourceSynced(rec.id, new Date().toISOString());
    }

    for (const session of collected.sessions) {
      const chapters = segmentSessionIntoChapters(session);
      const res = db.upsertSession(session, chapters);
      if (res.action === 'inserted') summary.sessionsInserted += 1;
      else if (res.action === 'updated') summary.sessionsUpdated += 1;
      else summary.sessionsUnchanged += 1;

      if (res.action !== 'unchanged') {
        summary.chaptersIndexed += chapters.length;
        summary.turnsIndexed += session.turns.length;
      }
    }

    if (params.modelConfig) {
      const pending = db.listChaptersMissingEmbeddings(100);
      if (pending.length > 0) {
        try {
          const vectors = await embedTexts(
            pending.map((p) => p.text),
            params.modelConfig,
          );
          for (let i = 0; i < pending.length; i += 1) {
            const p = pending[i];
            const v = vectors[i];
            if (p && v && v.length > 0) {
              db.updateChapterEmbedding(p.id, v);
            }
          }
        } catch (err) {
          summary.warnings.push(
            `Local embeddings skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    return summary;
  } finally {
    db.close();
  }
}

export async function syncAllRegisteredSources(params: {
  atlasDir?: string;
  accountFilter?: string;
  modelConfig?: LocalModelConfig;
}): Promise<SyncSummary> {
  const dir = resolveAtlasDir(params.atlasDir);
  const db = new AtlasDb(dir);
  let sources;
  try {
    sources = db.listSources(params.accountFilter);
  } finally {
    db.close();
  }

  const total: SyncSummary = {
    filesScanned: 0,
    filesSkipped: 0,
    sessionsInserted: 0,
    sessionsUpdated: 0,
    sessionsUnchanged: 0,
    chaptersIndexed: 0,
    turnsIndexed: 0,
    warnings: [],
  };

  for (const src of sources) {
    if (!existsSync(src.rootPath)) {
      total.warnings.push(`Source directory missing: ${src.rootPath}`);
      continue;
    }
    const sub = await importTargetIntoAtlas({
      atlasDir: dir,
      targetPath: src.rootPath,
      accountTag: src.accountTag,
      explicitSource: src.sourceType,
      registerSource: true,
      modelConfig: params.modelConfig,
    });
    total.filesScanned += sub.filesScanned;
    total.filesSkipped += sub.filesSkipped;
    total.sessionsInserted += sub.sessionsInserted;
    total.sessionsUpdated += sub.sessionsUpdated;
    total.sessionsUnchanged += sub.sessionsUnchanged;
    total.chaptersIndexed += sub.chaptersIndexed;
    total.turnsIndexed += sub.turnsIndexed;
    total.warnings.push(...sub.warnings);
  }

  return total;
}

export async function searchWithAtlas(params: {
  atlasDir?: string;
  options: SearchOptions;
  modelConfig?: LocalModelConfig;
}): Promise<ChapterHit[]> {
  const dir = resolveAtlasDir(params.atlasDir);
  let queryEmbedding = params.options.queryEmbedding;
  if (!queryEmbedding && params.modelConfig && params.options.query.trim()) {
    try {
      const vecs = await embedTexts([params.options.query], params.modelConfig);
      queryEmbedding = vecs[0];
    } catch {
      // Fall back transparently to FTS5 fuzzy keyword search when embed endpoint is unreachable.
    }
  }

  const db = new AtlasDb(dir);
  try {
    return db.searchChapters({ ...params.options, queryEmbedding });
  } finally {
    db.close();
  }
}

export async function stitchWithAtlas(params: {
  atlasDir?: string;
  options: SearchOptions;
  modelConfig?: LocalModelConfig;
}): Promise<StitchedTimeline> {
  const dir = resolveAtlasDir(params.atlasDir);
  const hits = await searchWithAtlas({
    atlasDir: dir,
    options: { ...params.options, limit: params.options.limit ?? 30 },
    modelConfig: params.modelConfig,
  });

  // Keep hits at least 35% as strong as the top match to prune accidental single-stopword noise.
  const topScore = hits[0]?.score ?? 0;
  const filteredHits =
    topScore > 0 ? hits.filter((h) => h.score >= topScore * 0.35 || h.matchedClues >= 2) : hits;

  const db = new AtlasDb(dir);
  try {
    const sessionContexts = new Map<number, StitchSessionContext>();
    for (const hit of filteredHits) {
      let ctx = sessionContexts.get(hit.sessionId);
      if (!ctx) {
        const meta = db.getSessionChapters(hit.sessionId);
        ctx = {
          totalChaptersInSession: meta.length,
          allChaptersMeta: meta.map((m) => ({
            chapterIndex: m.chapterIndex,
            title: m.title,
            startTurn: m.startTurn,
            endTurn: m.endTurn,
          })),
          turnsByChapterId: new Map(),
        };
        sessionContexts.set(hit.sessionId, ctx);
      }
      ctx.turnsByChapterId.set(
        hit.chapterId,
        db.getTurnsByChapterId(hit.chapterId, params.options.revealSecrets === true),
      );
    }

    return buildStitchedTimeline({
      query: params.options.query,
      accountScope: params.options.account,
      hits: filteredHits,
      sessionContexts,
      revealSecrets: params.options.revealSecrets === true,
    });
  } finally {
    db.close();
  }
}

export async function askWithLocalModel(params: {
  atlasDir?: string;
  question: string;
  account?: string;
  modelConfig: LocalModelConfig;
}): Promise<{ answer: string; timeline: StitchedTimeline }> {
  const timeline = await stitchWithAtlas({
    atlasDir: params.atlasDir,
    options: {
      query: params.question,
      account: params.account,
      limit: 12,
      revealSecrets: false,
    },
    modelConfig: params.modelConfig,
  });

  const compactContext = timeline.groups
    .map((g) => {
      const segs = g.segments
        .map((s) => {
          const turnsText = s.turns
            .map((t) => `[turn ${t.turnIndex} ${t.role}] ${redactText(t.content).text.slice(0, 600)}`)
            .join('\n');
          return `Chapter ${s.chapterIndex + 1} (${s.startedAt}, turns ${s.startTurn}-${s.endTurn}): ${s.chapterTitle}\n${turnsText}`;
        })
        .join('\n---\n');
      return `[${g.accountTag} | ${g.sourceType} | ${g.workspaceCwd || 'n/a'} | ${g.sessionTitle}]\n${segs}`;
    })
    .join('\n===\n');

  const answer = await askLocalModel({
    question: params.question,
    contextMarkdown: compactContext || 'No matching history found.',
    config: params.modelConfig,
  });

  return { answer, timeline };
}

export async function runDoctor(params: {
  atlasDir?: string;
  modelConfig?: LocalModelConfig;
}): Promise<{
  ok: boolean;
  nodeVersion: string;
  packageVersion: string;
  atlasDir: string;
  dbPath: string;
  fts5Ok: boolean;
  stats: ReturnType<AtlasDb['getStats']>;
  sources: Array<{ sourceType: SourceType; accountTag: string; rootPath: string; exists: boolean }>;
  localModel: { checked: boolean; reachable?: boolean; models?: string[]; detail?: string };
}> {
  const dir = resolveAtlasDir(params.atlasDir);
  const db = new AtlasDb(dir);
  try {
    let fts5Ok = false;
    try {
      db.db.prepare('SELECT count(*) FROM chapters_fts').get();
      fts5Ok = true;
    } catch {
      fts5Ok = false;
    }

    const stats = db.getStats();
    const sources = db.listSources().map((s) => ({
      sourceType: s.sourceType,
      accountTag: s.accountTag,
      rootPath: s.rootPath,
      exists: existsSync(s.rootPath),
    }));

    let localModel: { checked: boolean; reachable?: boolean; models?: string[]; detail?: string } = {
      checked: false,
    };
    if (params.modelConfig) {
      const probe = await checkModelEndpoint(params.modelConfig);
      localModel = { checked: true, ...probe };
    }

    return {
      ok: fts5Ok,
      nodeVersion: process.version,
      packageVersion: PACKAGE_VERSION,
      atlasDir: dir,
      dbPath: db.dbPath,
      fts5Ok,
      stats,
      sources,
      localModel,
    };
  } finally {
    db.close();
  }
}
