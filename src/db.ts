import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cosineSimilarity } from './chapter.js';
import { containsSecrets, redactText } from './redact.js';
import { buildIndexTokensText, buildTolerantFtsQuery } from './tokenize.js';
import type {
  ChapterHit,
  ChapterInput,
  ChapterTransitionKind,
  SearchOptions,
  SessionInput,
  SourceRecord,
  SourceType,
  TurnRole,
} from './types.js';

export class AtlasDb {
  readonly dbPath: string;
  readonly db: DatabaseSync;

  constructor(atlasDir: string) {
    this.dbPath = join(atlasDir, 'atlas.db');
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_type TEXT NOT NULL,
        account_tag TEXT NOT NULL,
        root_path TEXT NOT NULL,
        auto_discovered INTEGER NOT NULL DEFAULT 0,
        last_sync_at TEXT,
        UNIQUE(source_type, account_tag, root_path)
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_type TEXT NOT NULL,
        account_tag TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        workspace_cwd TEXT NOT NULL DEFAULT '',
        source_path TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        turn_count INTEGER NOT NULL,
        chapter_count INTEGER NOT NULL,
        UNIQUE(source_type, account_tag, external_id)
      );

      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        chapter_id INTEGER,
        turn_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        raw_content TEXT NOT NULL,
        redacted_content TEXT NOT NULL,
        has_secrets INTEGER NOT NULL DEFAULT 0,
        timestamp TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_turns_session_turn ON turns(session_id, turn_index);
      CREATE INDEX IF NOT EXISTS idx_turns_chapter ON turns(chapter_id);

      CREATE TABLE IF NOT EXISTS chapters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        chapter_index INTEGER NOT NULL,
        start_turn INTEGER NOT NULL,
        end_turn INTEGER NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        keywords_json TEXT NOT NULL,
        file_refs_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        transition_kind TEXT NOT NULL DEFAULT 'start',
        revisits_chapter_index INTEGER,
        transition_cue TEXT NOT NULL DEFAULT '',
        embedding_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_chapters_session ON chapters(session_id, chapter_index);

      CREATE VIRTUAL TABLE IF NOT EXISTS chapters_fts USING fts5(
        chapter_id UNINDEXED,
        session_id UNINDEXED,
        title,
        summary,
        keywords,
        file_refs,
        body_tokens,
        tokenize = 'unicode61'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        turn_id UNINDEXED,
        chapter_id UNINDEXED,
        session_id UNINDEXED,
        body_tokens,
        tokenize = 'unicode61'
      );
    `);

    const chCols = this.db.prepare("PRAGMA table_info('chapters')").all() as Array<{ name: string }>;
    const colSet = new Set(chCols.map((c) => c.name));
    if (!colSet.has('transition_kind')) {
      this.db.exec("ALTER TABLE chapters ADD COLUMN transition_kind TEXT NOT NULL DEFAULT 'start';");
    }
    if (!colSet.has('revisits_chapter_index')) {
      this.db.exec('ALTER TABLE chapters ADD COLUMN revisits_chapter_index INTEGER;');
    }
    if (!colSet.has('transition_cue')) {
      this.db.exec("ALTER TABLE chapters ADD COLUMN transition_cue TEXT NOT NULL DEFAULT '';");
    }
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint errors when opened read-only or already closing.
    }
    this.db.close();
  }

  registerSource(params: {
    sourceType: SourceType;
    accountTag: string;
    rootPath: string;
    autoDiscovered?: boolean;
  }): SourceRecord {
    this.db
      .prepare(
        `INSERT INTO sources (source_type, account_tag, root_path, auto_discovered)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_type, account_tag, root_path) DO NOTHING`,
      )
      .run(params.sourceType, params.accountTag, params.rootPath, params.autoDiscovered ? 1 : 0);

    const row = this.db
      .prepare(
        `SELECT id, source_type, account_tag, root_path, auto_discovered, last_sync_at
         FROM sources WHERE source_type = ? AND account_tag = ? AND root_path = ?`,
      )
      .get(params.sourceType, params.accountTag, params.rootPath) as {
      id: number;
      source_type: SourceType;
      account_tag: string;
      root_path: string;
      auto_discovered: number;
      last_sync_at: string | null;
    };

    return {
      id: row.id,
      sourceType: row.source_type,
      accountTag: row.account_tag,
      rootPath: row.root_path,
      autoDiscovered: row.auto_discovered === 1,
      lastSyncAt: row.last_sync_at,
    };
  }

  markSourceSynced(sourceId: number, iso: string): void {
    this.db.prepare('UPDATE sources SET last_sync_at = ? WHERE id = ?').run(iso, sourceId);
  }

  listSources(accountScope?: string): SourceRecord[] {
    const rows = (
      accountScope
        ? this.db
            .prepare(
              `SELECT id, source_type, account_tag, root_path, auto_discovered, last_sync_at
               FROM sources WHERE account_tag = ? ORDER BY account_tag, source_type, id`,
            )
            .all(accountScope)
        : this.db
            .prepare(
              `SELECT id, source_type, account_tag, root_path, auto_discovered, last_sync_at
               FROM sources ORDER BY account_tag, source_type, id`,
            )
            .all()
    ) as Array<{
      id: number;
      source_type: SourceType;
      account_tag: string;
      root_path: string;
      auto_discovered: number;
      last_sync_at: string | null;
    }>;

    return rows.map((r) => ({
      id: r.id,
      sourceType: r.source_type,
      accountTag: r.account_tag,
      rootPath: r.root_path,
      autoDiscovered: r.auto_discovered === 1,
      lastSyncAt: r.last_sync_at,
    }));
  }

  upsertSession(
    session: SessionInput,
    chapters: ChapterInput[],
  ): { sessionId: number; action: 'inserted' | 'updated' | 'unchanged' } {
    const existing = this.db
      .prepare(
        `SELECT id, fingerprint FROM sessions
         WHERE source_type = ? AND account_tag = ? AND external_id = ?`,
      )
      .get(session.sourceType, session.accountTag, session.externalId) as
      | { id: number; fingerprint: string }
      | undefined;

    if (existing && existing.fingerprint === session.fingerprint) {
      return { sessionId: existing.id, action: 'unchanged' };
    }

    this.db.exec('BEGIN');
    try {
      let sessionId: number;
      let action: 'inserted' | 'updated';

      if (existing) {
        sessionId = existing.id;
        action = 'updated';
        this.db.prepare('DELETE FROM chapters_fts WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM turns_fts WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM turns WHERE session_id = ?').run(sessionId);
        this.db.prepare('DELETE FROM chapters WHERE session_id = ?').run(sessionId);
        this.db
          .prepare(
            `UPDATE sessions SET title = ?, workspace_cwd = ?, source_path = ?,
             started_at = ?, updated_at = ?, fingerprint = ?, turn_count = ?, chapter_count = ?
             WHERE id = ?`,
          )
          .run(
            session.title,
            session.workspaceCwd ?? '',
            session.sourcePath,
            session.startedAt,
            session.updatedAt,
            session.fingerprint,
            session.turns.length,
            chapters.length,
            sessionId,
          );
      } else {
        action = 'inserted';
        const res = this.db
          .prepare(
            `INSERT INTO sessions
             (source_type, account_tag, external_id, title, workspace_cwd, source_path, started_at, updated_at, fingerprint, turn_count, chapter_count)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            session.sourceType,
            session.accountTag,
            session.externalId,
            session.title,
            session.workspaceCwd ?? '',
            session.sourcePath,
            session.startedAt,
            session.updatedAt,
            session.fingerprint,
            session.turns.length,
            chapters.length,
          );
        sessionId = Number(res.lastInsertRowid);
      }

      const insertChapter = this.db.prepare(
        `INSERT INTO chapters
         (session_id, chapter_index, start_turn, end_turn, title, summary, keywords_json, file_refs_json, started_at, updated_at, transition_kind, revisits_chapter_index, transition_cue, embedding_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertChapterFts = this.db.prepare(
        `INSERT INTO chapters_fts
         (chapter_id, session_id, title, summary, keywords, file_refs, body_tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertTurn = this.db.prepare(
        `INSERT INTO turns
         (session_id, chapter_id, turn_index, role, raw_content, redacted_content, has_secrets, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertTurnFts = this.db.prepare(
        `INSERT INTO turns_fts (turn_id, chapter_id, session_id, body_tokens) VALUES (?, ?, ?, ?)`,
      );

      const turnToChapterId = new Map<number, number>();
      for (const ch of chapters) {
        const chRes = insertChapter.run(
          sessionId,
          ch.chapterIndex,
          ch.startTurn,
          ch.endTurn,
          ch.title,
          ch.summary,
          JSON.stringify(ch.keywords),
          JSON.stringify(ch.fileRefs),
          ch.startedAt,
          ch.updatedAt,
          ch.transitionKind ?? 'start',
          ch.revisitsChapterIndex ?? null,
          ch.transitionCue ?? '',
          ch.embedding ? JSON.stringify(ch.embedding) : null,
        );
        const chapterId = Number(chRes.lastInsertRowid);
        for (let ti = ch.startTurn; ti <= ch.endTurn; ti += 1) {
          turnToChapterId.set(ti, chapterId);
        }

        insertChapterFts.run(
          chapterId,
          sessionId,
          buildIndexTokensText(ch.title),
          buildIndexTokensText(ch.summary),
          ch.keywords.join(' '),
          ch.fileRefs.join(' '),
          buildIndexTokensText(ch.searchBody),
        );
      }

      for (const turn of session.turns) {
        const redacted = redactText(turn.content);
        const hasSecrets = redacted.findings.length > 0 || containsSecrets(turn.content) ? 1 : 0;
        const chapterId = turnToChapterId.get(turn.turnIndex) ?? null;
        const tRes = insertTurn.run(
          sessionId,
          chapterId,
          turn.turnIndex,
          turn.role,
          turn.content,
          redacted.text,
          hasSecrets,
          turn.timestamp ?? session.startedAt,
        );
        const turnId = Number(tRes.lastInsertRowid);
        insertTurnFts.run(turnId, chapterId ?? 0, sessionId, buildIndexTokensText(redacted.text));
      }

      this.db.exec('COMMIT');
      return { sessionId, action };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  updateChapterEmbedding(chapterId: number, embedding: number[]): void {
    this.db
      .prepare('UPDATE chapters SET embedding_json = ? WHERE id = ?')
      .run(JSON.stringify(embedding), chapterId);
  }

  listChaptersMissingEmbeddings(limit = 50): Array<{ id: number; text: string }> {
    const rows = this.db
      .prepare(
        `SELECT c.id, c.title, c.summary
         FROM chapters c WHERE c.embedding_json IS NULL LIMIT ?`,
      )
      .all(limit) as Array<{ id: number; title: string; summary: string }>;
    return rows.map((r) => ({ id: r.id, text: `${r.title}\n${r.summary}` }));
  }

  searchChapters(options: SearchOptions): ChapterHit[] {
    const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
    const { ftsQuery, clues } = buildTolerantFtsQuery(options.query);
    if (!ftsQuery && !options.queryEmbedding) {
      return [];
    }

    const filterClauses: string[] = [];
    const filterArgs: Array<string | number> = [];

    if (options.account) {
      filterClauses.push('s.account_tag = ?');
      filterArgs.push(options.account);
    }
    if (options.source) {
      filterClauses.push('s.source_type = ?');
      filterArgs.push(options.source);
    }
    if (options.since) {
      filterClauses.push('c.updated_at >= ?');
      filterArgs.push(options.since);
    }
    if (options.until) {
      filterClauses.push('c.started_at <= ?');
      filterArgs.push(options.until);
    }
    if (options.cwd) {
      filterClauses.push('s.workspace_cwd LIKE ?');
      filterArgs.push(`%${options.cwd}%`);
    }
    if (options.sessionId !== undefined) {
      filterClauses.push('s.id = ?');
      filterArgs.push(options.sessionId);
    }

    const whereExtra = filterClauses.length > 0 ? `AND ${filterClauses.join(' AND ')}` : '';
    const candidateByChapterId = new Map<
      number,
      {
        row: {
          chapter_id: number;
          session_id: number;
          chapter_index: number;
          source_type: SourceType;
          account_tag: string;
          workspace_cwd: string;
          session_title: string;
          chapter_title: string;
          summary: string;
          start_turn: number;
          end_turn: number;
          started_at: string;
          updated_at: string;
          source_path: string;
          file_refs_json: string;
          keywords_json: string;
          embedding_json: string | null;
        };
        bm25Rank?: number;
        vecRank?: number;
        vecScore: number;
        matchedClues: number;
        hasSecrets: boolean;
        snippet: string;
      }
    >();

    if (ftsQuery) {
      const ftsSql = `
        SELECT c.id AS chapter_id, c.session_id, c.chapter_index,
               s.source_type, s.account_tag, s.workspace_cwd, s.title AS session_title,
               c.title AS chapter_title, c.summary, c.start_turn, c.end_turn,
               c.started_at, c.updated_at, s.source_path, c.file_refs_json,
               c.keywords_json, c.embedding_json,
               bm25(chapters_fts, 4.0, 2.0, 2.5, 2.0, 1.0) AS rank_score
        FROM chapters_fts
        JOIN chapters c ON c.id = chapters_fts.chapter_id
        JOIN sessions s ON s.id = c.session_id
        WHERE chapters_fts MATCH ? ${whereExtra}
        ORDER BY rank_score ASC
        LIMIT ?
      `;
      const ftsRows = this.db.prepare(ftsSql).all(ftsQuery, ...filterArgs, Math.max(limit * 4, 40)) as Array<
        Record<string, unknown>
      >;

      ftsRows.forEach((raw, idx) => {
        const chapterId = Number(raw.chapter_id);
        const turnInfo = this.getChapterMatchPreview(chapterId, clues, options.revealSecrets === true);
        candidateByChapterId.set(chapterId, {
          row: raw as never,
          bm25Rank: idx + 1,
          vecScore: 0,
          matchedClues: turnInfo.matchedClues,
          hasSecrets: turnInfo.hasSecrets,
          snippet: turnInfo.snippet || String(raw.summary ?? ''),
        });
      });
    }

    if (options.queryEmbedding && options.queryEmbedding.length > 0) {
      const vecWhere = filterClauses.length > 0 ? `AND ${filterClauses.join(' AND ')}` : '';
      const vecRows = this.db
        .prepare(
          `SELECT c.id AS chapter_id, c.session_id, c.chapter_index,
                  s.source_type, s.account_tag, s.workspace_cwd, s.title AS session_title,
                  c.title AS chapter_title, c.summary, c.start_turn, c.end_turn,
                  c.started_at, c.updated_at, s.source_path, c.file_refs_json,
                  c.keywords_json, c.embedding_json
           FROM chapters c
           JOIN sessions s ON s.id = c.session_id
           WHERE c.embedding_json IS NOT NULL ${vecWhere}`,
        )
        .all(...filterArgs) as Array<Record<string, unknown>>;

      const scoredVec = vecRows
        .map((r) => {
          const vec = JSON.parse(String(r.embedding_json)) as number[];
          return { row: r, sim: cosineSimilarity(options.queryEmbedding ?? [], vec) };
        })
        .filter((x) => x.sim > 0.2)
        .sort((a, b) => b.sim - a.sim)
        .slice(0, Math.max(limit * 4, 40));

      scoredVec.forEach((entry, idx) => {
        const chapterId = Number(entry.row.chapter_id);
        const existing = candidateByChapterId.get(chapterId);
        if (existing) {
          existing.vecRank = idx + 1;
          existing.vecScore = entry.sim;
        } else {
          const turnInfo = this.getChapterMatchPreview(chapterId, clues, options.revealSecrets === true);
          candidateByChapterId.set(chapterId, {
            row: entry.row as never,
            vecRank: idx + 1,
            vecScore: entry.sim,
            matchedClues: turnInfo.matchedClues,
            hasSecrets: turnInfo.hasSecrets,
            snippet: turnInfo.snippet || String(entry.row.summary ?? ''),
          });
        }
      });
    }

    const totalClues = clues.length;
    const hits: ChapterHit[] = [];

    for (const cand of candidateByChapterId.values()) {
      const r = cand.row;
      const rrfBm25 = cand.bm25Rank ? 1 / (60 + cand.bm25Rank) : 0;
      const rrfVec = cand.vecRank ? 1 / (60 + cand.vecRank) : 0;
      const clueBonus = totalClues > 0 ? (cand.matchedClues / totalClues) * 0.02 : 0;
      const combinedScore = Number((rrfBm25 + rrfVec + clueBonus + cand.vecScore * 0.01).toFixed(6));

      hits.push({
        chapterId: r.chapter_id,
        sessionId: r.session_id,
        chapterIndex: r.chapter_index,
        sourceType: r.source_type,
        accountTag: r.account_tag,
        workspaceCwd: r.workspace_cwd,
        sessionTitle: options.revealSecrets ? r.session_title : redactText(r.session_title).text,
        chapterTitle: options.revealSecrets ? r.chapter_title : redactText(r.chapter_title).text,
        summary: options.revealSecrets ? r.summary : redactText(r.summary).text,
        snippet: cand.snippet,
        startTurn: r.start_turn,
        endTurn: r.end_turn,
        startedAt: r.started_at,
        updatedAt: r.updated_at,
        sourcePath: options.revealSecrets ? r.source_path : redactText(r.source_path).text,
        score: combinedScore,
        matchedClues: cand.matchedClues,
        totalClues,
        hasSecrets: cand.hasSecrets,
        fileRefs: JSON.parse(r.file_refs_json) as string[],
      });
    }

    hits.sort((a, b) => b.score - a.score || b.matchedClues - a.matchedClues);
    return hits.slice(0, limit);
  }

  private getChapterMatchPreview(
    chapterId: number,
    clues: string[],
    revealSecrets: boolean,
  ): { matchedClues: number; hasSecrets: boolean; snippet: string } {
    const turns = this.db
      .prepare(
        `SELECT role, raw_content, redacted_content, has_secrets
         FROM turns WHERE chapter_id = ? ORDER BY turn_index ASC`,
      )
      .all(chapterId) as Array<{
      role: TurnRole;
      raw_content: string;
      redacted_content: string;
      has_secrets: number;
    }>;

    const hasSecrets = turns.some((t) => t.has_secrets === 1);
    const matchedSet = new Set<string>();
    let bestLine = '';
    let bestCount = -1;

    for (const t of turns) {
      const visibleText = revealSecrets ? t.raw_content : t.redacted_content;
      const hay = t.redacted_content.toLowerCase();
      let count = 0;
      for (const clue of clues) {
        if (hay.includes(clue)) {
          matchedSet.add(clue);
          count += 1;
        }
      }
      if (count > bestCount) {
        bestCount = count;
        bestLine = `${t.role}: ${visibleText.replace(/\s+/g, ' ').slice(0, 180)}`;
      }
    }

    return {
      matchedClues: matchedSet.size,
      hasSecrets,
      snippet: bestLine,
    };
  }

  browseSessions(params: {
    account?: string;
    source?: SourceType;
    since?: string;
    until?: string;
    cwd?: string;
    limit?: number;
  }): Array<{
    id: number;
    sourceType: SourceType;
    accountTag: string;
    externalId: string;
    title: string;
    workspaceCwd: string;
    sourcePath: string;
    startedAt: string;
    updatedAt: string;
    turnCount: number;
    chapterCount: number;
  }> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (params.account) {
      clauses.push('account_tag = ?');
      args.push(params.account);
    }
    if (params.source) {
      clauses.push('source_type = ?');
      args.push(params.source);
    }
    if (params.since) {
      clauses.push('updated_at >= ?');
      args.push(params.since);
    }
    if (params.until) {
      clauses.push('started_at <= ?');
      args.push(params.until);
    }
    if (params.cwd) {
      clauses.push('workspace_cwd LIKE ?');
      args.push(`%${params.cwd}%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(params.limit ?? 30, 200));

    const rows = this.db
      .prepare(
        `SELECT id, source_type, account_tag, external_id, title, workspace_cwd, source_path,
                started_at, updated_at, turn_count, chapter_count
         FROM sessions ${where} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: Number(r.id),
      sourceType: r.source_type as SourceType,
      accountTag: String(r.account_tag),
      externalId: String(r.external_id),
      title: redactText(String(r.title)).text,
      workspaceCwd: String(r.workspace_cwd),
      sourcePath: redactText(String(r.source_path)).text,
      startedAt: String(r.started_at),
      updatedAt: String(r.updated_at),
      turnCount: Number(r.turn_count),
      chapterCount: Number(r.chapter_count),
    }));
  }

  getSessionMeta(sessionId: number): {
    id: number;
    sourceType: SourceType;
    accountTag: string;
    title: string;
    workspaceCwd: string;
    sourcePath: string;
    startedAt: string;
    updatedAt: string;
    turnCount: number;
    chapterCount: number;
  } | null {
    const r = this.db
      .prepare(
        `SELECT id, source_type, account_tag, title, workspace_cwd, source_path,
                started_at, updated_at, turn_count, chapter_count
         FROM sessions WHERE id = ?`,
      )
      .get(sessionId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: Number(r.id),
      sourceType: r.source_type as SourceType,
      accountTag: String(r.account_tag),
      title: redactText(String(r.title)).text,
      workspaceCwd: String(r.workspace_cwd),
      sourcePath: redactText(String(r.source_path)).text,
      startedAt: String(r.started_at),
      updatedAt: String(r.updated_at),
      turnCount: Number(r.turn_count),
      chapterCount: Number(r.chapter_count),
    };
  }

  getSessionChapters(sessionId: number): Array<{
    id: number;
    chapterIndex: number;
    title: string;
    summary: string;
    startTurn: number;
    endTurn: number;
    startedAt: string;
    updatedAt: string;
    keywords: string[];
    fileRefs: string[];
    transitionKind: ChapterTransitionKind;
    revisitsChapterIndex: number | null;
    transitionCue: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, chapter_index, title, summary, start_turn, end_turn, started_at, updated_at,
                keywords_json, file_refs_json, transition_kind, revisits_chapter_index, transition_cue
         FROM chapters WHERE session_id = ? ORDER BY chapter_index ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      chapterIndex: Number(r.chapter_index),
      title: String(r.title),
      summary: String(r.summary),
      startTurn: Number(r.start_turn),
      endTurn: Number(r.end_turn),
      startedAt: String(r.started_at),
      updatedAt: String(r.updated_at),
      keywords: JSON.parse(String(r.keywords_json)) as string[],
      fileRefs: JSON.parse(String(r.file_refs_json)) as string[],
      transitionKind: (r.transition_kind as ChapterTransitionKind) || 'start',
      revisitsChapterIndex:
        r.revisits_chapter_index === null || r.revisits_chapter_index === undefined
          ? null
          : Number(r.revisits_chapter_index),
      transitionCue: redactText(String(r.transition_cue ?? '')).text,
    }));
  }

  getTurnWindow(
    sessionId: number,
    startTurn: number,
    endTurn: number,
    revealSecrets = false,
  ): Array<{ turnIndex: number; chapterId: number; role: TurnRole; content: string; timestamp: string; hasSecrets: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT turn_index, chapter_id, role, raw_content, redacted_content, timestamp, has_secrets
         FROM turns
         WHERE session_id = ? AND turn_index >= ? AND turn_index <= ?
         ORDER BY turn_index ASC`,
      )
      .all(sessionId, startTurn, endTurn) as Array<{
      turn_index: number;
      chapter_id: number;
      role: TurnRole;
      raw_content: string;
      redacted_content: string;
      timestamp: string;
      has_secrets: number;
    }>;

    return rows.map((r) => ({
      turnIndex: r.turn_index,
      chapterId: r.chapter_id,
      role: r.role,
      content: revealSecrets ? r.raw_content : r.redacted_content,
      timestamp: r.timestamp,
      hasSecrets: r.has_secrets === 1,
    }));
  }

  getTurnsByChapterId(
    chapterId: number,
    revealSecrets = false,
  ): Array<{ turnIndex: number; role: TurnRole; content: string; timestamp: string; hasSecrets: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT turn_index, role, raw_content, redacted_content, timestamp, has_secrets
         FROM turns WHERE chapter_id = ? ORDER BY turn_index ASC`,
      )
      .all(chapterId) as Array<{
      turn_index: number;
      role: TurnRole;
      raw_content: string;
      redacted_content: string;
      timestamp: string;
      has_secrets: number;
    }>;

    return rows.map((r) => ({
      turnIndex: r.turn_index,
      role: r.role,
      content: revealSecrets ? r.raw_content : r.redacted_content,
      timestamp: r.timestamp,
      hasSecrets: r.has_secrets === 1,
    }));
  }

  getStats(accountScope?: string): {
    totalSources: number;
    totalSessions: number;
    totalChapters: number;
    totalTurns: number;
    secretBearingTurns: number;
    embeddedChapters: number;
    byAccount: Array<{ accountTag: string; sessions: number; turns: number }>;
    bySource: Array<{ sourceType: SourceType; sessions: number; turns: number }>;
  } {
    const where = accountScope ? 'WHERE account_tag = ?' : '';
    const args = accountScope ? [accountScope] : [];

    const totals = this.db
      .prepare(
        `SELECT COUNT(*) AS sessions, COALESCE(SUM(turn_count), 0) AS turns, COALESCE(SUM(chapter_count), 0) AS chapters
         FROM sessions ${where}`,
      )
      .get(...args) as { sessions: number; turns: number; chapters: number };

    const srcCount = (
      accountScope
        ? this.db.prepare('SELECT COUNT(*) AS cnt FROM sources WHERE account_tag = ?').get(accountScope)
        : this.db.prepare('SELECT COUNT(*) AS cnt FROM sources').get()
    ) as { cnt: number };

    const secretTurns = (
      accountScope
        ? this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM turns t JOIN sessions s ON s.id = t.session_id
               WHERE t.has_secrets = 1 AND s.account_tag = ?`,
            )
            .get(accountScope)
        : this.db.prepare('SELECT COUNT(*) AS cnt FROM turns WHERE has_secrets = 1').get()
    ) as { cnt: number };

    const embedded = (
      accountScope
        ? this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM chapters c JOIN sessions s ON s.id = c.session_id
               WHERE c.embedding_json IS NOT NULL AND s.account_tag = ?`,
            )
            .get(accountScope)
        : this.db.prepare('SELECT COUNT(*) AS cnt FROM chapters WHERE embedding_json IS NOT NULL').get()
    ) as { cnt: number };

    const byAccount = this.db
      .prepare(
        `SELECT account_tag AS accountTag, COUNT(*) AS sessions, COALESCE(SUM(turn_count), 0) AS turns
         FROM sessions ${where} GROUP BY account_tag ORDER BY sessions DESC`,
      )
      .all(...args) as Array<{ accountTag: string; sessions: number; turns: number }>;

    const bySource = this.db
      .prepare(
        `SELECT source_type AS sourceType, COUNT(*) AS sessions, COALESCE(SUM(turn_count), 0) AS turns
         FROM sessions ${where} GROUP BY source_type ORDER BY sessions DESC`,
      )
      .all(...args) as Array<{ sourceType: SourceType; sessions: number; turns: number }>;

    return {
      totalSources: Number(srcCount.cnt),
      totalSessions: Number(totals.sessions),
      totalChapters: Number(totals.chapters),
      totalTurns: Number(totals.turns),
      secretBearingTurns: Number(secretTurns.cnt),
      embeddedChapters: Number(embedded.cnt),
      byAccount,
      bySource,
    };
  }
}
