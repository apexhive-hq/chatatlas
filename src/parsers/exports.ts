import { parseMarkdownTranscript } from './agents.js';
import { extractTextContent, finalizeSession, inferExternalIdFromPath, normalizeRole, normalizeTimestamp } from './common.js';
import type { SessionInput, TurnRole } from '../types.js';

export function parseChatGptExport(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).conversations)
      ? ((parsed as Record<string, unknown>).conversations as unknown[])
      : [];

  const sessions: SessionInput[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const conv = item as Record<string, unknown>;
    const mapping = conv.mapping && typeof conv.mapping === 'object' ? (conv.mapping as Record<string, unknown>) : null;
    if (!mapping) continue;

    const orderedNodes: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    let nodeId = typeof conv.current_node === 'string' ? conv.current_node : '';

    if (nodeId && mapping[nodeId]) {
      while (nodeId && !seen.has(nodeId)) {
        seen.add(nodeId);
        const node = mapping[nodeId];
        if (!node || typeof node !== 'object') break;
        const rec = node as Record<string, unknown>;
        orderedNodes.push(rec);
        nodeId = typeof rec.parent === 'string' ? rec.parent : '';
      }
      orderedNodes.reverse();
    } else {
      for (const val of Object.values(mapping)) {
        if (val && typeof val === 'object') orderedNodes.push(val as Record<string, unknown>);
      }
    }

    const turns: Array<{ role: TurnRole; content: string; timestamp?: string }> = [];
    for (const node of orderedNodes) {
      const msg = node.message && typeof node.message === 'object' ? (node.message as Record<string, unknown>) : null;
      if (!msg) continue;
      const author = msg.author && typeof msg.author === 'object' ? (msg.author as Record<string, unknown>) : null;
      const role = normalizeRole(author?.role);
      if (role === 'system') continue;
      const { text } = extractTextContent(msg.content);
      if (!text) continue;
      turns.push({
        role,
        content: text,
        timestamp: normalizeTimestamp(msg.create_time ?? conv.create_time, fallbackIso),
      });
    }

    const session = finalizeSession({
      sourceType: 'chatgpt-export',
      accountTag,
      externalId: String(conv.id ?? conv.conversation_id ?? `${inferExternalIdFromPath(filePath)}#${i}`),
      title: typeof conv.title === 'string' ? conv.title : undefined,
      sourcePath: filePath,
      turns,
      fallbackTimestamp: normalizeTimestamp(conv.create_time, fallbackIso),
    });
    if (session) sessions.push(session);
  }
  return sessions;
}

export function parseClaudeExport(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).conversations)
      ? ((parsed as Record<string, unknown>).conversations as unknown[])
      : [parsed];

  const sessions: SessionInput[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const conv = item as Record<string, unknown>;
    const msgs = Array.isArray(conv.chat_messages) ? conv.chat_messages : null;
    if (!msgs) continue;

    const turns: Array<{ role: TurnRole; content: string; timestamp?: string }> = [];
    for (const m of msgs) {
      if (!m || typeof m !== 'object') continue;
      const rec = m as Record<string, unknown>;
      const role = normalizeRole(rec.sender ?? rec.role);
      const { text } = extractTextContent(rec.text ?? rec.content);
      if (text) {
        turns.push({
          role,
          content: text,
          timestamp: normalizeTimestamp(rec.created_at ?? rec.updated_at ?? conv.created_at, fallbackIso),
        });
      }
    }

    const session = finalizeSession({
      sourceType: 'claude-export',
      accountTag,
      externalId: String(conv.uuid ?? conv.id ?? `${inferExternalIdFromPath(filePath)}#${i}`),
      title: typeof conv.name === 'string' ? conv.name : undefined,
      sourcePath: filePath,
      turns,
      fallbackTimestamp: normalizeTimestamp(conv.created_at, fallbackIso),
    });
    if (session) sessions.push(session);
  }
  return sessions;
}

/** Linear-time HTML tag stripper (zero nested regex backtracking) for Google Takeout HTML. */
function stripHtmlTagsLinear(html: string): string {
  const out: string[] = [];
  let inTag = false;
  let inScriptOrStyle = false;
  let tagBuf = '';
  for (let i = 0; i < html.length; i += 1) {
    const ch = html[i] ?? '';
    if (ch === '<') {
      inTag = true;
      tagBuf = '';
      continue;
    }
    if (ch === '>' && inTag) {
      inTag = false;
      const low = tagBuf.trim().toLowerCase();
      if (low.startsWith('script') || low.startsWith('style')) inScriptOrStyle = true;
      if (low.startsWith('/script') || low.startsWith('/style')) inScriptOrStyle = false;
      if (low === 'br' || low.startsWith('p') || low.startsWith('/div') || low.startsWith('/li')) {
        out.push('\n');
      }
      continue;
    }
    if (inTag) {
      if (tagBuf.length < 32) tagBuf += ch;
      continue;
    }
    if (!inScriptOrStyle) out.push(ch);
  }
  return out
    .join('')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function parseGeminiTakeout(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  if (filePath.toLowerCase().endsWith('.html') || raw.trimStart().startsWith('<')) {
    const plain = stripHtmlTagsLinear(raw);
    const lines = plain
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const turns: Array<{ role: TurnRole; content: string; timestamp?: string }> = [];
    for (const line of lines) {
      if (/^(Prompted|User|You)\s*:/i.test(line)) {
        turns.push({ role: 'user', content: line.replace(/^(Prompted|User|You)\s*:\s*/i, ''), timestamp: fallbackIso });
      } else if (/^(Gemini|Model|Response)\s*:/i.test(line)) {
        turns.push({
          role: 'assistant',
          content: line.replace(/^(Gemini|Model|Response)\s*:\s*/i, ''),
          timestamp: fallbackIso,
        });
      } else if (turns.length > 0) {
        const last = turns[turns.length - 1];
        if (last) last.content = `${last.content}\n${line}`;
      }
    }
    const session = finalizeSession({
      sourceType: 'gemini-takeout',
      accountTag,
      externalId: inferExternalIdFromPath(filePath),
      sourcePath: filePath,
      turns,
      fallbackTimestamp: fallbackIso,
    });
    return session ? [session] : [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const items = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).conversations)
      ? ((parsed as Record<string, unknown>).conversations as unknown[])
      : [parsed];

  const sessions: SessionInput[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const turns: Array<{ role: TurnRole; content: string; timestamp?: string }> = [];
    const ts = normalizeTimestamp(rec.time ?? rec.timestamp ?? rec.created_at, fallbackIso);

    if (Array.isArray(rec.messages)) {
      for (const m of rec.messages) {
        if (!m || typeof m !== 'object') continue;
        const msg = m as Record<string, unknown>;
        const { text } = extractTextContent(msg.text ?? msg.content ?? msg.parts);
        if (text) {
          turns.push({
            role: normalizeRole(msg.role ?? msg.author),
            content: text,
            timestamp: normalizeTimestamp(msg.time ?? msg.timestamp, ts),
          });
        }
      }
    } else if (typeof rec.prompt === 'string' || typeof rec.title === 'string') {
      const promptText = (typeof rec.prompt === 'string' ? rec.prompt : String(rec.title ?? '')).replace(/^Prompted\s+/i, '');
      if (promptText.trim()) turns.push({ role: 'user', content: promptText.trim(), timestamp: ts });
      const { text: respText } = extractTextContent(rec.response ?? rec.answer ?? rec.subtitles);
      if (respText) turns.push({ role: 'assistant', content: respText, timestamp: ts });
    }

    const session = finalizeSession({
      sourceType: 'gemini-takeout',
      accountTag,
      externalId: String(rec.id ?? `${inferExternalIdFromPath(filePath)}#${i}`),
      title: typeof rec.title === 'string' ? rec.title : undefined,
      sourcePath: filePath,
      turns,
      fallbackTimestamp: ts,
    });
    if (session) sessions.push(session);
  }
  return sessions;
}

export function parseGrokExport(
  raw: string,
  filePath: string,
  accountTag: string,
  fallbackIso?: string,
): SessionInput[] {
  if (filePath.toLowerCase().endsWith('.md')) {
    return parseMarkdownTranscript(raw, filePath, accountTag, 'grok-export', fallbackIso);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const root = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const items = Array.isArray(parsed)
    ? parsed
    : root && Array.isArray(root.conversations)
      ? root.conversations
      : [parsed];

  const sessions: SessionInput[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const entry = items[i];
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const convObj =
      rec.conversation && typeof rec.conversation === 'object' ? (rec.conversation as Record<string, unknown>) : rec;
    const responses =
      (Array.isArray(rec.responses) && rec.responses) ||
      (Array.isArray(rec.messages) && rec.messages) ||
      (Array.isArray(convObj.messages) && convObj.messages) ||
      [];

    const turns: Array<{ role: TurnRole; content: string; timestamp?: string }> = [];
    for (const r of responses) {
      if (!r || typeof r !== 'object') continue;
      const rObj = r as Record<string, unknown>;
      const msg =
        rObj.response && typeof rObj.response === 'object' ? (rObj.response as Record<string, unknown>) : rObj;
      const role = normalizeRole(msg.sender ?? msg.role);
      const { text } = extractTextContent(msg.message ?? msg.text ?? msg.content);
      if (text) {
        turns.push({
          role,
          content: text,
          timestamp: normalizeTimestamp(msg.create_time ?? msg.created_at ?? msg.timestamp, fallbackIso),
        });
      }
    }

    const session = finalizeSession({
      sourceType: 'grok-export',
      accountTag,
      externalId: String(convObj.id ?? `${inferExternalIdFromPath(filePath)}#${i}`),
      title: typeof convObj.title === 'string' ? convObj.title : undefined,
      sourcePath: filePath,
      turns,
      fallbackTimestamp: normalizeTimestamp(convObj.create_time ?? convObj.created_at, fallbackIso),
    });
    if (session) sessions.push(session);
  }
  return sessions;
}
