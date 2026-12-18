import { createHash } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { redactText } from '../redact.js';
import { extractStructuralAnchors } from '../tokenize.js';
import type { SessionInput, SourceType, TurnInput, TurnRole } from '../types.js';

export function normalizeRole(raw: unknown): TurnRole {
  const val = typeof raw === 'string' ? raw.toLowerCase().trim() : '';
  if (val === 'user' || val === 'human') return 'user';
  if (val === 'assistant' || val === 'model' || val === 'ai' || val === 'bot') return 'assistant';
  if (val === 'tool' || val === 'function') return 'tool';
  if (val === 'system' || val === 'developer') return 'system';
  return 'assistant';
}

export function normalizeTimestamp(raw: unknown, fallbackIso?: string): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return normalizeTimestamp(Number(trimmed), fallbackIso);
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return fallbackIso ?? new Date(0).toISOString();
}

export function extractTextContent(value: unknown): { text: string; toolNames: string[] } {
  const toolNames = new Set<string>();
  if (typeof value === 'string') {
    return { text: value.trim(), toolNames: [] };
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        if (item.trim()) parts.push(item.trim());
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (obj.type === 'tool_use' && typeof obj.name === 'string') {
          toolNames.add(obj.name);
        }
        if (typeof obj.text === 'string' && obj.text.trim()) {
          parts.push(obj.text.trim());
        } else if (typeof obj.content === 'string' && obj.content.trim()) {
          parts.push(obj.content.trim());
        } else if (obj.type === 'tool_use' && typeof obj.name === 'string') {
          parts.push(`[tool:${obj.name}]`);
        }
      }
    }
    return { text: parts.join('\n').trim(), toolNames: [...toolNames] };
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj.parts)) {
      return extractTextContent(obj.parts);
    }
    if (typeof obj.text === 'string') {
      return { text: obj.text.trim(), toolNames: [] };
    }
    if (typeof obj.content === 'string' || Array.isArray(obj.content)) {
      return extractTextContent(obj.content);
    }
  }
  return { text: '', toolNames: [] };
}

export function finalizeSession(params: {
  sourceType: SourceType;
  accountTag: string;
  externalId: string;
  title?: string;
  workspaceCwd?: string;
  sourcePath: string;
  turns: Array<{
    role: TurnRole;
    content: string;
    timestamp?: string;
    toolNames?: string[];
  }>;
  fallbackTimestamp?: string;
}): SessionInput | null {
  const cleanedTurns: TurnInput[] = [];
  for (const t of params.turns) {
    const content = t.content.trim();
    if (!content) continue;
    const anchors = extractStructuralAnchors(content);
    cleanedTurns.push({
      turnIndex: cleanedTurns.length,
      role: t.role,
      content,
      timestamp: normalizeTimestamp(t.timestamp, params.fallbackTimestamp),
      toolNames: t.toolNames ?? [],
      fileRefs: anchors.fileRefs,
    });
  }

  if (cleanedTurns.length === 0) return null;

  const firstUser = cleanedTurns.find((t) => t.role === 'user');
  const rawTitle = params.title?.trim() || firstUser?.content || cleanedTurns[0]?.content || 'Untitled session';
  const title = redactText(rawTitle).text.replace(/\s+/g, ' ').slice(0, 110);

  const startedAt = cleanedTurns[0]?.timestamp ?? normalizeTimestamp(params.fallbackTimestamp);
  const updatedAt = cleanedTurns[cleanedTurns.length - 1]?.timestamp ?? startedAt;

  const digestHash = createHash('sha256');
  digestHash.update(`${params.sourceType}|${params.accountTag}|${params.externalId}|${params.workspaceCwd ?? ''}|`);
  for (const t of cleanedTurns) {
    digestHash.update(`${t.turnIndex}:${t.role}:${t.timestamp ?? ''}:${t.content}\n`);
  }

  return {
    sourceType: params.sourceType,
    accountTag: params.accountTag.trim() || 'default',
    externalId: params.externalId,
    title,
    workspaceCwd: params.workspaceCwd ?? '',
    sourcePath: params.sourcePath,
    startedAt,
    updatedAt,
    turns: cleanedTurns,
    fingerprint: digestHash.digest('hex'),
  };
}

export function inferExternalIdFromPath(filePath: string): string {
  const base = basename(filePath);
  const parent = basename(dirname(filePath));
  return parent ? `${parent}/${base}` : base;
}
