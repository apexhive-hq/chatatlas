import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { MAX_FILE_BYTES, SKIPPED_DIR_SEGMENTS } from '../constants.js';
import { readZipEntries } from '../zip.js';
import {
  parseAntigravityJsonl,
  parseClaudeCodeJsonl,
  parseCodexJsonl,
  parseCursorJson,
  parseCursorSqlite,
  parseGenericJsonl,
  parseMarkdownTranscript,
} from './agents.js';
import {
  parseChatGptExport,
  parseClaudeExport,
  parseGeminiTakeout,
  parseGrokExport,
} from './exports.js';
import type { SessionInput, SourceType } from '../types.js';

function detectSourceTypeFromText(raw: string, filePath: string): SourceType | null {
  const lowerPath = filePath.toLowerCase().replace(/\\/g, '/');
  const ext = extname(lowerPath);

  if (ext === '.vscdb' || (ext === '.db' && lowerPath.includes('cursor'))) {
    return 'cursor';
  }
  if (ext === '.md') {
    if (lowerPath.includes('grok')) return 'grok-export';
    return 'markdown-dir';
  }
  if (ext === '.html' || ext === '.htm') {
    if (raw.includes('Prompted') || raw.includes('Gemini')) return 'gemini-takeout';
    return null;
  }

  if (ext === '.jsonl') {
    const firstLine = raw.split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (!firstLine) return null;
    try {
      const obj = JSON.parse(firstLine) as Record<string, unknown>;
      if (obj.type === 'session_meta' || obj.type === 'response_item') return 'codex-cli';
      if (obj.sessionId || obj.type === 'user' || obj.type === 'assistant') return 'claude-code';
      if (obj.step_index !== undefined && typeof obj.source === 'string' && typeof obj.type === 'string') {
        return 'antigravity';
      }
      if (obj.parts !== undefined || obj.workspace !== undefined) return 'antigravity';
      if (obj.role !== undefined || obj.sender !== undefined) {
        if (lowerPath.includes('antigravity') || lowerPath.includes('transcript')) return 'antigravity';
        return 'jsonl-generic';
      }
    } catch {
      return 'jsonl-generic';
    }
    return 'jsonl-generic';
  }

  if (ext === '.json') {
    const head = raw.slice(0, 4096);
    if (head.includes('"mapping"') && head.includes('"current_node"')) return 'chatgpt-export';
    if (head.includes('"chat_messages"')) return 'claude-export';
    if (head.includes('"responses"') || (head.includes('"conversation"') && head.includes('"sender"'))) {
      return 'grok-export';
    }
    if (head.includes('"bubbles"') || head.includes('"tabs"')) return 'cursor';
    if (head.includes('"prompt"') || head.includes('"subtitles"') || lowerPath.includes('takeout')) {
      return 'gemini-takeout';
    }
  }

  return null;
}

export function parseBufferForSource(params: {
  data: Buffer;
  virtualPath: string;
  accountTag: string;
  explicitSource?: SourceType;
  fallbackIso?: string;
}): SessionInput[] {
  if (params.data.includes(0)) return [];
  const raw = params.data.toString('utf8');
  if (!raw.trim()) return [];

  const source = params.explicitSource ?? detectSourceTypeFromText(raw, params.virtualPath);
  if (!source) return [];

  switch (source) {
    case 'claude-code':
      return parseClaudeCodeJsonl(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'codex-cli':
      return parseCodexJsonl(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'antigravity':
      return parseAntigravityJsonl(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'cursor':
      return parseCursorJson(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'markdown-dir':
      return parseMarkdownTranscript(raw, params.virtualPath, params.accountTag, 'markdown-dir', params.fallbackIso);
    case 'jsonl-generic':
      return parseGenericJsonl(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'chatgpt-export':
      return parseChatGptExport(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'claude-export':
      return parseClaudeExport(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'gemini-takeout':
      return parseGeminiTakeout(raw, params.virtualPath, params.accountTag, params.fallbackIso);
    case 'grok-export':
      return parseGrokExport(raw, params.virtualPath, params.accountTag, params.fallbackIso);
  }
}

export interface CollectSessionsResult {
  sessions: SessionInput[];
  filesScanned: number;
  filesSkipped: number;
  warnings: string[];
}

function parseSingleFilePath(
  filePath: string,
  accountTag: string,
  explicitSource?: SourceType,
): { sessions: SessionInput[]; skipped: number; warnings: string[] } {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) return { sessions: [], skipped: 1, warnings: [] };
  if (st.size > MAX_FILE_BYTES) {
    return { sessions: [], skipped: 1, warnings: [`Skipped oversized file (>32 MiB): ${filePath}`] };
  }

  const ext = extname(filePath).toLowerCase();
  const fallbackIso = st.mtime.toISOString();

  if (ext === '.vscdb' || ext === '.db') {
    if (explicitSource && explicitSource !== 'cursor') return { sessions: [], skipped: 1, warnings: [] };
    const sessions = parseCursorSqlite(filePath, accountTag, fallbackIso);
    return { sessions, skipped: sessions.length === 0 ? 1 : 0, warnings: [] };
  }

  if (ext === '.zip') {
    const buf = readFileSync(filePath);
    const { entries, skipped } = readZipEntries(buf);
    const sessions: SessionInput[] = [];
    for (const entry of entries) {
      const entryExt = extname(entry.name).toLowerCase();
      if (!['.json', '.jsonl', '.md', '.html', '.htm'].includes(entryExt)) continue;
      sessions.push(
        ...parseBufferForSource({
          data: entry.data,
          virtualPath: `${filePath}!${entry.name}`,
          accountTag,
          explicitSource,
          fallbackIso,
        }),
      );
    }
    return { sessions, skipped, warnings: [] };
  }

  if (!['.json', '.jsonl', '.md', '.html', '.htm'].includes(ext)) {
    return { sessions: [], skipped: 0, warnings: [] };
  }

  const buf = readFileSync(filePath);
  const sessions = parseBufferForSource({
    data: buf,
    virtualPath: filePath,
    accountTag,
    explicitSource,
    fallbackIso,
  });
  return { sessions, skipped: 0, warnings: [] };
}

export function collectSessionsFromTarget(params: {
  targetPath: string;
  accountTag: string;
  explicitSource?: SourceType;
}): CollectSessionsResult {
  const result: CollectSessionsResult = {
    sessions: [],
    filesScanned: 0,
    filesSkipped: 0,
    warnings: [],
  };

  let rootStat;
  try {
    rootStat = statSync(params.targetPath);
  } catch {
    result.warnings.push(`Path not found: ${params.targetPath}`);
    return result;
  }

  if (rootStat.isFile()) {
    result.filesScanned = 1;
    const parsed = parseSingleFilePath(params.targetPath, params.accountTag, params.explicitSource);
    result.sessions.push(...parsed.sessions);
    result.filesSkipped += parsed.skipped;
    result.warnings.push(...parsed.warnings);
    return result;
  }

  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        result.filesSkipped += 1;
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIR_SEGMENTS.has(entry.name.toLowerCase())) {
          result.filesSkipped += 1;
          continue;
        }
        walk(fullPath);
      } else if (entry.isFile()) {
        result.filesScanned += 1;
        try {
          const parsed = parseSingleFilePath(fullPath, params.accountTag, params.explicitSource);
          result.sessions.push(...parsed.sessions);
          result.filesSkipped += parsed.skipped;
          result.warnings.push(...parsed.warnings);
        } catch (err) {
          result.filesSkipped += 1;
          result.warnings.push(`Error parsing ${fullPath}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  };

  walk(params.targetPath);
  return result;
}
