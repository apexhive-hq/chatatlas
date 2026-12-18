import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractTextContent, finalizeSession, inferExternalIdFromPath, normalizeRole, normalizeTimestamp } from './common.js';
import type { SessionInput, SourceType, TurnRole } from '../types.js';

function parseJsonLines(raw: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Skip corrupt JSONL lines gracefully without failing the whole sync.
    }
  }
  return rows;
}

export function parseClaudeCodeJsonl(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  const rows = parseJsonLines(raw);
  let externalId = inferExternalIdFromPath(filePath);
  let workspaceCwd = '';
  const turns: Array<{ role: TurnRole; content: string; timestamp?: string; toolNames?: string[] }> = [];

  for (const row of rows) {
    if (typeof row.sessionId === 'string' && row.sessionId.trim()) {
      externalId = row.sessionId.trim();
    }
    if (typeof row.cwd === 'string' && row.cwd.trim() && !workspaceCwd) {
      workspaceCwd = row.cwd.trim();
    }

    const rowType = typeof row.type === 'string' ? row.type : '';
    const msg = row.message && typeof row.message === 'object' ? (row.message as Record<string, unknown>) : null;
    if (rowType === 'user' || rowType === 'assistant' || msg) {
      const role = normalizeRole(msg?.role ?? rowType);
      const { text, toolNames } = extractTextContent(msg?.content ?? row.content ?? row.text);
      if (text) {
        turns.push({
          role,
          content: text,
          timestamp: normalizeTimestamp(row.timestamp, fallbackIso),
          toolNames,
        });
      }
    }
  }

  const session = finalizeSession({
    sourceType: 'claude-code',
    accountTag,
    externalId,
    workspaceCwd,
    sourcePath: filePath,
    turns,
    fallbackTimestamp: fallbackIso,
  });
  return session ? [session] : [];
}

export function parseCodexJsonl(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  const rows = parseJsonLines(raw);
  let externalId = inferExternalIdFromPath(filePath);
  let workspaceCwd = '';
  const turns: Array<{ role: TurnRole; content: string; timestamp?: string; toolNames?: string[] }> = [];

  for (const row of rows) {
    const payload = row.payload && typeof row.payload === 'object' ? (row.payload as Record<string, unknown>) : null;
    if (row.type === 'session_meta' && payload) {
      if (typeof payload.id === 'string' && payload.id.trim()) externalId = payload.id.trim();
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) workspaceCwd = payload.cwd.trim();
      continue;
    }

    if (row.type === 'response_item' && payload) {
      const role = normalizeRole(payload.role);
      const { text, toolNames } = extractTextContent(payload.content ?? payload.text);
      if (text) {
        turns.push({
          role,
          content: text,
          timestamp: normalizeTimestamp(row.timestamp ?? payload.timestamp, fallbackIso),
          toolNames,
        });
      }
      continue;
    }

    if (row.type === 'event_msg' && payload && typeof payload.message === 'string') {
      const eventType = typeof payload.type === 'string' ? payload.type : '';
      const role: TurnRole = eventType.includes('user') ? 'user' : 'assistant';
      turns.push({
        role,
        content: payload.message,
        timestamp: normalizeTimestamp(row.timestamp, fallbackIso),
      });
    }
  }

  const session = finalizeSession({
    sourceType: 'codex-cli',
    accountTag,
    externalId,
    workspaceCwd,
    sourcePath: filePath,
    turns,
    fallbackTimestamp: fallbackIso,
  });
  return session ? [session] : [];
}

export function parseAntigravityJsonl(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  const rows = parseJsonLines(raw);
  const normalizedPath = filePath.replace(/\\/g, '/');
  const sysLogsMatch = normalizedPath.match(/([^/]+)\/\.system_generated\/logs\/[^/]+$/i);
  const parentDir = basename(dirname(filePath));
  const grandDir = basename(dirname(dirname(filePath)));
  const externalId = sysLogsMatch?.[1]
    ? sysLogsMatch[1]
    : grandDir && grandDir !== '.' && grandDir !== 'brain' && grandDir !== '.system_generated'
      ? grandDir
      : parentDir && parentDir !== '.system_generated' && parentDir !== 'logs'
        ? parentDir
        : inferExternalIdFromPath(filePath);

  let workspaceCwd = '';
  const turns: Array<{ role: TurnRole; content: string; timestamp?: string; toolNames?: string[] }> = [];

  for (const row of rows) {
    if (typeof row.workspace === 'string' && row.workspace.trim() && !workspaceCwd) {
      workspaceCwd = row.workspace.trim();
    }

    const rowSource = typeof row.source === 'string' ? row.source.toUpperCase() : '';
    const rowType = typeof row.type === 'string' ? row.type.toUpperCase() : '';
    if (rowSource === 'SYSTEM') {
      continue;
    }

    let roleVal: unknown = row.role ?? row.author ?? row.sender;
    if (!roleVal) {
      if (rowSource === 'USER_EXPLICIT' || rowType === 'USER_INPUT') {
        roleVal = 'user';
      } else if (rowSource === 'MODEL' && rowType === 'PLANNER_RESPONSE') {
        roleVal = 'assistant';
      }
    }

    const { text, toolNames } = extractTextContent(row.content ?? row.text ?? row.parts ?? row.message);
    if (roleVal && text) {
      turns.push({
        role: normalizeRole(roleVal),
        content: text,
        timestamp: normalizeTimestamp(row.timestamp ?? row.createdAt ?? row.created_at, fallbackIso),
        toolNames,
      });
    }
  }

  const session = finalizeSession({
    sourceType: 'antigravity',
    accountTag,
    externalId,
    workspaceCwd,
    sourcePath: filePath,
    turns,
    fallbackTimestamp: fallbackIso,
  });
  return session ? [session] : [];
}

function extractCursorSessionsFromJsonBlob(
  blob: unknown,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  if (!blob || typeof blob !== 'object') return [];
  const obj = blob as Record<string, unknown>;
  const sessions: SessionInput[] = [];

  const tabs = Array.isArray(obj.tabs) ? obj.tabs : Array.isArray(obj.conversations) ? obj.conversations : null;
  const candidateContainers: unknown[] = tabs ?? [obj];

  for (let idx = 0; idx < candidateContainers.length; idx += 1) {
    const entry = candidateContainers[idx];
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawBubbles =
      (Array.isArray(rec.bubbles) && rec.bubbles) ||
      (Array.isArray(rec.messages) && rec.messages) ||
      (Array.isArray(rec.conversation) && rec.conversation) ||
      [];
    const turns: Array<{ role: TurnRole; content: string; timestamp?: string }> = [];
    for (const b of rawBubbles) {
      if (!b || typeof b !== 'object') continue;
      const bubble = b as Record<string, unknown>;
      const typeVal = bubble.type ?? bubble.role ?? bubble.sender;
      const role: TurnRole =
        typeVal === 1 || String(typeVal).toLowerCase() === 'user' ? 'user' : 'assistant';
      const { text } = extractTextContent(bubble.text ?? bubble.rawText ?? bubble.content ?? bubble.richText);
      if (text) {
        turns.push({
          role,
          content: text,
          timestamp: normalizeTimestamp(bubble.createdAt ?? bubble.timestamp ?? rec.lastSendTime, fallbackIso),
        });
      }
    }
    const extId = String(rec.tabId ?? rec.id ?? rec.composerId ?? `${inferExternalIdFromPath(filePath)}#${idx}`);
    const session = finalizeSession({
      sourceType: 'cursor',
      accountTag,
      externalId: extId,
      title: typeof rec.chatTitle === 'string' ? rec.chatTitle : typeof rec.name === 'string' ? rec.name : undefined,
      workspaceCwd: typeof rec.workspace === 'string' ? rec.workspace : '',
      sourcePath: filePath,
      turns,
      fallbackTimestamp: fallbackIso,
    });
    if (session) sessions.push(session);
  }
  return sessions;
}

export function parseCursorJson(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return extractCursorSessionsFromJsonBlob(parsed, filePath, accountTag, fallbackIso);
  } catch {
    return [];
  }
}

export function parseCursorSqlite(filePath: string, accountTag: string, fallbackIso?: string): SessionInput[] {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tables.map((t) => t.name));
    const sessions: SessionInput[] = [];

    for (const tbl of ['ItemTable', 'cursorDiskKV']) {
      if (!tableNames.has(tbl)) continue;
      const rows = db
        .prepare(
          `SELECT key, value FROM "${tbl}" WHERE key LIKE '%chat%' OR key LIKE '%composer%' OR key LIKE '%bubble%' OR key LIKE '%conversation%'`,
        )
        .all() as Array<{ key: string; value: unknown }>;
      for (const row of rows) {
        if (typeof row.value !== 'string') continue;
        try {
          const parsed = JSON.parse(row.value) as unknown;
          sessions.push(...extractCursorSessionsFromJsonBlob(parsed, `${filePath}#${row.key}`, accountTag, fallbackIso));
        } catch {
          // Ignore non-JSON KV rows
        }
      }
    }
    return sessions;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export function parseMarkdownTranscript(
  raw: string,
  filePath: string,
  accountTag: string,
  sourceType: SourceType = 'markdown-dir',
  fallbackIso?: string,
): SessionInput[] {
  const lines = raw.split(/\r?\n/);
  const turns: Array<{ role: TurnRole; content: string; timestamp?: string }> = [];
  let title = '';
  let currentRole: TurnRole | null = null;
  let buffer: string[] = [];

  const flush = () => {
    if (currentRole && buffer.length > 0) {
      const content = buffer.join('\n').trim();
      if (content) turns.push({ role: currentRole, content, timestamp: fallbackIso });
    }
    buffer = [];
  };

  for (const line of lines) {
    if (!title && /^#\s+(.+)$/.test(line)) {
      title = line.replace(/^#\s+/, '').trim();
      continue;
    }
    const headerMatch =
      line.match(/^#{1,4}\s+(User|Human|Assistant|Claude|ChatGPT|Gemini|Grok|Model)\b[:\s-]*(.*)$/i) ??
      line.match(/^\*\*(User|Human|Assistant|Claude|ChatGPT|Gemini|Grok|Model)\s*:?\*\*\s*(.*)$/i) ??
      line.match(/^(User|Human|Assistant|Claude|ChatGPT|Gemini|Grok)\s*:\s*(.*)$/i);
    if (headerMatch) {
      flush();
      const speaker = (headerMatch[1] ?? '').toLowerCase();
      currentRole = speaker === 'user' || speaker === 'human' ? 'user' : 'assistant';
      if (headerMatch[2]?.trim()) {
        buffer.push(headerMatch[2].trim());
      }
      continue;
    }
    if (!currentRole && line.trim()) {
      currentRole = 'user';
    }
    buffer.push(line);
  }
  flush();

  const session = finalizeSession({
    sourceType,
    accountTag,
    externalId: inferExternalIdFromPath(filePath),
    title: title || basename(filePath, '.md'),
    sourcePath: filePath,
    turns,
    fallbackTimestamp: fallbackIso,
  });
  return session ? [session] : [];
}

export function parseGenericJsonl(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  const rows = parseJsonLines(raw);
  const turns: Array<{ role: TurnRole; content: string; timestamp?: string; toolNames?: string[] }> = [];
  let workspaceCwd = '';
  for (const row of rows) {
    if (typeof row.cwd === 'string' && row.cwd.trim() && !workspaceCwd) workspaceCwd = row.cwd.trim();
    const roleRaw = row.role ?? row.sender ?? row.author;
    const { text, toolNames } = extractTextContent(row.content ?? row.text ?? row.message);
    if (roleRaw && text) {
      turns.push({
        role: normalizeRole(roleRaw),
        content: text,
        timestamp: normalizeTimestamp(row.timestamp ?? row.created_at ?? row.createdAt, fallbackIso),
        toolNames,
      });
    }
  }

  const session = finalizeSession({
    sourceType: 'jsonl-generic',
    accountTag,
    externalId: inferExternalIdFromPath(filePath),
    workspaceCwd,
    sourcePath: filePath,
    turns,
    fallbackTimestamp: fallbackIso,
  });
  return session ? [session] : [];
}
