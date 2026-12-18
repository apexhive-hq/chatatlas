import { existsSync } from 'node:fs';
import { formatHandoffMarkdown } from './chapter.js';
import { PACKAGE_NAME, PACKAGE_VERSION, VALID_SOURCES } from './constants.js';
import { AtlasDb } from './db.js';
import { redactText } from './redact.js';
import { searchWithAtlas, stitchWithAtlas } from './atlas.js';
import type { SourceType } from './types.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'atlas_list_sources',
    description:
      'List registered AI/chat accounts, platforms, and aggregate session/chapter counts (zero raw secrets).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account: { type: 'string', description: 'Optional account scope filter.' },
      },
    },
  },
  {
    name: 'atlas_search',
    description:
      'Low-token step 1: search across AI chats & agents using tolerant partial clues and return compact redacted chapter cards with exact coordinates.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Keywords, partial clues, file names, or vague topic description.' },
        account: { type: 'string', description: 'Optional account filter (overridden if server locked to --scope).' },
        source: { type: 'string', enum: [...VALID_SOURCES], description: 'Optional platform/agent filter.' },
        since: { type: 'string', description: 'Optional ISO start date filter.' },
        until: { type: 'string', description: 'Optional ISO end date filter.' },
        cwd: { type: 'string', description: 'Optional workspace path substring filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: 'atlas_stitch_topic',
    description:
      'Reconstruct an A -> B -> C -> A interleaved thread (or cross-account timeline) keeping only matching chapters and folding unrelated intervals.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Topic query to stitch across turns and sessions.' },
        account: { type: 'string', description: 'Optional account filter.' },
        source: { type: 'string', enum: [...VALID_SOURCES] },
        since: { type: 'string' },
        until: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 30 },
      },
    },
  },
  {
    name: 'atlas_get_turns',
    description:
      'Low-token step 2: inspect a specific turn range inside a session by sessionId after locating it in atlas_search (secrets always redacted).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId', 'startTurn', 'endTurn'],
      properties: {
        sessionId: { type: 'integer', minimum: 1 },
        startTurn: { type: 'integer', minimum: 0 },
        endTurn: { type: 'integer', minimum: 0 },
      },
    },
  },
  {
    name: 'atlas_export_handoff',
    description:
      'Generate a clean redacted Markdown handoff bundle containing only stitched topic chapters with full account/platform coordinates.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string' },
        account: { type: 'string' },
        source: { type: 'string', enum: [...VALID_SOURCES] },
        limit: { type: 'integer', minimum: 1, maximum: 25 },
      },
    },
  },
  {
    name: 'atlas_chapters',
    description:
      'Inspect the full chronological chapter timeline of a session including topic evolution markers (start, evolved, jump, return) and turning-point cues.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'integer', minimum: 1 },
      },
    },
  },
];

function asToolText(payload: unknown, isError = false): Record<string, unknown> {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export interface McpRuntimeOptions {
  atlasDir: string;
  lockedScope?: string;
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  opts: McpRuntimeOptions,
): Promise<Record<string, unknown> | null> {
  if (req.id === undefined && req.method.startsWith('notifications/')) {
    return null;
  }

  const respond = (result: unknown) => ({ jsonrpc: '2.0', id: req.id ?? null, result });
  const fail = (code: number, message: string) => ({
    jsonrpc: '2.0',
    id: req.id ?? null,
    error: { code, message },
  });

  if (req.method === 'initialize') {
    return respond({
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: PACKAGE_NAME, version: PACKAGE_VERSION },
    });
  }

  if (req.method === 'ping') {
    return respond({});
  }

  if (req.method === 'tools/list') {
    return respond({ tools: TOOLS });
  }

  if (req.method === 'tools/call') {
    const params = req.params ?? {};
    const name = typeof params.name === 'string' ? params.name : '';
    const args = (typeof params.arguments === 'object' && params.arguments !== null
      ? params.arguments
      : {}) as Record<string, unknown>;

    // Enforce hard --scope lock: callers cannot override lockedScope to cross account boundaries.
    const effectiveAccount =
      opts.lockedScope && opts.lockedScope.trim()
        ? opts.lockedScope.trim()
        : typeof args.account === 'string' && args.account.trim()
          ? args.account.trim()
          : undefined;

    const sourceVal = typeof args.source === 'string' ? args.source.trim() : undefined;
    const source =
      sourceVal && (VALID_SOURCES as readonly string[]).includes(sourceVal)
        ? (sourceVal as SourceType)
        : undefined;

    try {
      switch (name) {
        case 'atlas_list_sources': {
          if (!existsSync(opts.atlasDir)) {
            return respond(
              asToolText({
                lockedScope: opts.lockedScope ?? null,
                sources: [],
                stats: { totalSources: 0, totalSessions: 0, totalChapters: 0, totalTurns: 0 },
              }),
            );
          }
          const db = new AtlasDb(opts.atlasDir);
          try {
            return respond(
              asToolText({
                lockedScope: opts.lockedScope ?? null,
                sources: db.listSources(effectiveAccount).map((s) => ({
                  ...s,
                  rootPath: redactText(s.rootPath).text,
                })),
                stats: db.getStats(effectiveAccount),
              }),
            );
          } finally {
            db.close();
          }
        }

        case 'atlas_search': {
          const query = typeof args.query === 'string' ? args.query : '';
          const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, args.limit), 50) : 10;
          const hits = await searchWithAtlas({
            atlasDir: opts.atlasDir,
            options: {
              query,
              account: effectiveAccount,
              source,
              since: typeof args.since === 'string' ? args.since : undefined,
              until: typeof args.until === 'string' ? args.until : undefined,
              cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
              limit,
              revealSecrets: false,
            },
          });
          return respond(
            asToolText({
              lockedScope: opts.lockedScope ?? null,
              query,
              hits: hits.map((h) => ({
                chapterId: h.chapterId,
                sessionId: h.sessionId,
                chapterIndex: h.chapterIndex,
                accountTag: h.accountTag,
                sourceType: h.sourceType,
                workspaceCwd: h.workspaceCwd,
                startedAt: h.startedAt,
                turnRange: [h.startTurn, h.endTurn],
                chapterTitle: h.chapterTitle,
                snippet: redactText(h.snippet).text,
                score: h.score,
                hasRedactedSecrets: h.hasSecrets,
              })),
            }),
          );
        }

        case 'atlas_stitch_topic': {
          const query = typeof args.query === 'string' ? args.query : '';
          const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, args.limit), 30) : 20;
          const timeline = await stitchWithAtlas({
            atlasDir: opts.atlasDir,
            options: {
              query,
              account: effectiveAccount,
              source,
              since: typeof args.since === 'string' ? args.since : undefined,
              until: typeof args.until === 'string' ? args.until : undefined,
              limit,
              revealSecrets: false,
            },
          });
          return respond(asToolText(timeline));
        }

        case 'atlas_get_turns': {
          const sessionId = Number(args.sessionId);
          const startTurn = Math.max(0, Number(args.startTurn));
          const endTurn = Math.min(startTurn + 40, Math.max(startTurn, Number(args.endTurn)));
          const db = new AtlasDb(opts.atlasDir);
          try {
            const meta = db.getSessionMeta(sessionId);
            if (!meta) {
              return respond(asToolText({ error: `Session ${sessionId} not found.` }, true));
            }
            if (effectiveAccount && meta.accountTag !== effectiveAccount) {
              return respond(
                asToolText({ error: `Access denied: session belongs to another account scope.` }, true),
              );
            }
            const turns = db.getTurnWindow(sessionId, startTurn, endTurn, false).map((t) => ({
              ...t,
              content: redactText(t.content).text,
            }));
            return respond(asToolText({ session: meta, turns }));
          } finally {
            db.close();
          }
        }

        case 'atlas_export_handoff': {
          const query = typeof args.query === 'string' ? args.query : '';
          const limit = typeof args.limit === 'number' ? Math.min(Math.max(1, args.limit), 25) : 15;
          const timeline = await stitchWithAtlas({
            atlasDir: opts.atlasDir,
            options: {
              query,
              account: effectiveAccount,
              source,
              limit,
              revealSecrets: false,
            },
          });
          return respond(asToolText({ markdown: formatHandoffMarkdown(timeline) }));
        }

        case 'atlas_chapters': {
          const sessionId = Number(args.sessionId);
          const db = new AtlasDb(opts.atlasDir);
          try {
            const meta = db.getSessionMeta(sessionId);
            if (!meta) {
              return respond(asToolText({ error: `Session ${sessionId} not found.` }, true));
            }
            if (effectiveAccount && meta.accountTag !== effectiveAccount) {
              return respond(
                asToolText({ error: `Access denied: session belongs to another account scope.` }, true),
              );
            }
            const chapters = db.getSessionChapters(sessionId);
            return respond(asToolText({ session: meta, chapters }));
          } finally {
            db.close();
          }
        }

        default:
          return fail(-32601, `Unknown tool: ${name}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return respond(asToolText({ error: msg }, true));
    }
  }

  return fail(-32601, `Method not found: ${req.method}`);
}

export async function startMcpServer(opts: McpRuntimeOptions): Promise<void> {
  let buffer = Buffer.alloc(0);
  let frameMode: 'content-length' | 'ndjson' = 'ndjson';
  let queue: Promise<void> = Promise.resolve();

  const sendPayload = (payload: Record<string, unknown>) => {
    const json = JSON.stringify(payload);
    if (frameMode === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const enqueueText = (text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      try {
        const req = JSON.parse(trimmed) as JsonRpcRequest;
        const reply = await handleMcpRequest(req, opts);
        if (reply) sendPayload(reply);
      } catch {
        sendPayload({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
    });
  };

  await new Promise<void>((resolveDone) => {
    process.stdin.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length > 0) {
        const headerText = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
        if (/^Content-Length:/i.test(headerText)) {
          frameMode = 'content-length';
          const sepIdx = buffer.indexOf('\r\n\r\n');
          if (sepIdx === -1) break;
          const headers = buffer.subarray(0, sepIdx).toString('utf8');
          const match = /Content-Length:\s*(\d+)/i.exec(headers);
          if (!match) {
            buffer = buffer.subarray(sepIdx + 4);
            continue;
          }
          const len = Number(match[1]);
          const bodyStart = sepIdx + 4;
          if (buffer.length < bodyStart + len) break;
          const msg = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
          buffer = buffer.subarray(bodyStart + len);
          enqueueText(msg);
        } else {
          const nlIdx = buffer.indexOf(0x0a);
          if (nlIdx === -1) break;
          const line = buffer.subarray(0, nlIdx).toString('utf8');
          buffer = buffer.subarray(nlIdx + 1);
          if (line.trim()) {
            frameMode = 'ndjson';
            enqueueText(line);
          }
        }
      }
    });

    process.stdin.on('end', () => {
      if (buffer.length > 0 && !/^Content-Length:/i.test(buffer.toString('utf8'))) {
        enqueueText(buffer.toString('utf8'));
      }
      void queue.finally(() => resolveDone());
    });
  });
}
