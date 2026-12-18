#!/usr/bin/env node
import {
  askWithLocalModel,
  importTargetIntoAtlas,
  initAtlas,
  runDoctor,
  searchWithAtlas,
  stitchWithAtlas,
  syncAllRegisteredSources,
} from './atlas.js';
import { formatHandoffMarkdown } from './chapter.js';
import { resolveAtlasDir, VALID_SOURCES } from './constants.js';
import { AtlasDb } from './db.js';
import { runDemoWalkthrough } from './demo.js';
import { helpText, versionText } from './helptext.js';
import { startMcpServer } from './mcp.js';
import { redactText } from './redact.js';
import type { LocalModelConfig, SourceType } from './types.js';

interface ParsedCli {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'atlas',
  'account',
  'scope',
  'source',
  'since',
  'until',
  'cwd',
  'turns',
  'limit',
  'provider',
  'endpoint',
  'model',
  'embed-model',
]);

const BOOLEAN_FLAGS = new Set([
  'help',
  'version',
  'demo',
  'json',
  'no-auto-discover',
  'reveal-secrets',
  'allow-remote',
]);

function parseCliArgs(argv: string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] ?? '';
    if (token === '-h') {
      flags.help = true;
      continue;
    }
    if (token === '-v') {
      flags.version = true;
      continue;
    }
    if (token.startsWith('--')) {
      const name = token.slice(2);
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
        continue;
      }
      if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (!next || next.startsWith('--')) {
          throw new Error(`Option --${name} requires a value.`);
        }
        flags[name] = next;
        i += 1;
        continue;
      }
      throw new Error(`Unknown option: ${token}`);
    }
    positionals.push(token);
  }

  return { positionals, flags };
}

function getStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function buildModelConfig(flags: Record<string, string | boolean>): LocalModelConfig | undefined {
  const providerRaw = getStr(flags, 'provider');
  const endpointRaw = getStr(flags, 'endpoint');
  const chatModel = getStr(flags, 'model');
  const embedModel = getStr(flags, 'embed-model');
  if (!providerRaw && !endpointRaw && !chatModel && !embedModel) {
    return undefined;
  }
  const provider =
    providerRaw === 'openai-compat'
      ? 'openai-compat'
      : providerRaw === 'ollama' || !providerRaw
        ? 'ollama'
        : null;
  if (!provider) {
    throw new Error(`Unsupported --provider: ${providerRaw}. Use ollama or openai-compat.`);
  }
  const defaultEndpoint = provider === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234';
  return {
    provider,
    endpoint: endpointRaw ?? defaultEndpoint,
    chatModel,
    embedModel,
    allowRemote: flags['allow-remote'] === true,
  };
}

function validateSourceFlag(raw?: string): SourceType | undefined {
  if (!raw) return undefined;
  if ((VALID_SOURCES as readonly string[]).includes(raw)) return raw as SourceType;
  throw new Error(`Invalid --source "${raw}". Allowed: ${VALID_SOURCES.join(', ')}`);
}

async function main(): Promise<number> {
  const rawArgv = process.argv.slice(2);
  if (rawArgv.length === 0) {
    process.stderr.write('Error: missing command. Run `chatatlas --help` for usage.\n');
    return 2;
  }

  let parsed: ParsedCli;
  try {
    parsed = parseCliArgs(rawArgv);
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  const { positionals, flags } = parsed;
  if (flags.help) {
    process.stdout.write(helpText());
    return 0;
  }
  if (flags.version) {
    process.stdout.write(`${versionText()}\n`);
    return 0;
  }

  const asJson = flags.json === true;
  const atlasDir = resolveAtlasDir(getStr(flags, 'atlas'));
  const revealSecrets = flags['reveal-secrets'] === true;

  if (flags.demo) {
    const res = await runDemoWalkthrough();
    if (asJson) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          'chatatlas --demo',
          '',
          `1) Sync & Dedup: inserted=${res.syncFirst.sessionsInserted}, chapters=${res.syncFirst.chaptersIndexed}, re-sync unchanged=${res.syncSecond.sessionsUnchanged}`,
          `2) Fuzzy Partial-Clue Search (company scope): ${res.fuzzyHitsCount} chapter hit(s)`,
          `3) A -> B -> C -> A Stitching & Transitions: ${res.stitchedSegments} stitched segment(s), ${res.stitchedOmittedChapters} folded (${res.transitionKinds.join(' -> ')}, returnDetected=${res.hasReturnTransition ? 'PASS' : 'FAIL'})`,
          `4) Scope Isolation (company excludes personal): ${res.scopeBlockedPersonal ? 'PASS' : 'FAIL'}`,
          `5) Secret Redaction & Local Reveal: redacted=${res.secretRedactedInDefault ? 'PASS' : 'FAIL'}, localReveal=${res.secretRestoredWithReveal ? 'PASS' : 'FAIL'}`,
          '',
          res.handoffPreview.trimEnd(),
          '',
          `Demo result: ${res.ok ? 'PASS' : 'FAIL'}`,
        ].join('\n') + '\n',
      );
    }
    return res.ok ? 0 : 1;
  }

  const cmd = positionals[0];
  if (!cmd) {
    process.stderr.write('Error: missing command. Run `chatatlas --help` for usage.\n');
    return 2;
  }

  try {
    const modelConfig = buildModelConfig(flags);
    const sourceFilter = validateSourceFlag(getStr(flags, 'source'));
    const accountFilter = getStr(flags, 'scope') ?? getStr(flags, 'account');
    const limit = getStr(flags, 'limit') ? Math.max(1, Number(getStr(flags, 'limit'))) : undefined;

    switch (cmd) {
      case 'init': {
        const res = initAtlas({ atlasDir, autoDiscover: flags['no-auto-discover'] !== true });
        if (asJson) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        else {
          process.stdout.write(
            `Initialized ChatAtlas at ${res.atlasDir}\nDatabase: ${res.dbPath}\nAuto-discovered local sources: ${res.discovered} (total registered: ${res.sourcesCount})\n`,
          );
        }
        return 0;
      }

      case 'import': {
        const targetPath = positionals[1];
        if (!targetPath) {
          process.stderr.write('Error: `import <path>` requires a directory or file path.\n');
          return 2;
        }
        const accountTag = getStr(flags, 'account') ?? 'default';
        const res = await importTargetIntoAtlas({
          atlasDir,
          targetPath,
          accountTag,
          explicitSource: sourceFilter,
          modelConfig,
        });
        if (asJson) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        else {
          process.stdout.write(
            `Imported account="${accountTag}": scanned=${res.filesScanned}, skipped=${res.filesSkipped}, inserted=${res.sessionsInserted}, updated=${res.sessionsUpdated}, unchanged=${res.sessionsUnchanged}, chapters=${res.chaptersIndexed}\n`,
          );
        }
        return 0;
      }

      case 'sync': {
        const res = await syncAllRegisteredSources({
          atlasDir,
          accountFilter,
          modelConfig,
        });
        if (asJson) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        else {
          process.stdout.write(
            `Synced sources: scanned=${res.filesScanned}, inserted=${res.sessionsInserted}, updated=${res.sessionsUpdated}, unchanged=${res.sessionsUnchanged}, chapters=${res.chaptersIndexed}\n`,
          );
        }
        return 0;
      }

      case 'search': {
        const query = positionals.slice(1).join(' ').trim();
        if (!query) {
          process.stderr.write('Error: `search <query>` requires a query string.\n');
          return 2;
        }
        const hits = await searchWithAtlas({
          atlasDir,
          options: {
            query,
            account: accountFilter,
            source: sourceFilter,
            since: getStr(flags, 'since'),
            until: getStr(flags, 'until'),
            cwd: getStr(flags, 'cwd'),
            limit,
            revealSecrets,
          },
          modelConfig,
        });
        if (asJson) process.stdout.write(`${JSON.stringify({ query, hits }, null, 2)}\n`);
        else {
          if (hits.length === 0) {
            process.stdout.write(`No matching chapters for "${query}".\n`);
            return 0;
          }
          for (const h of hits) {
            process.stdout.write(
              `[${h.accountTag} | ${h.sourceType} | ${h.startedAt.slice(0, 10)} | session=${h.sessionId} turns=${h.startTurn}-${h.endTurn}] ${h.chapterTitle}\n  ${h.snippet}\n`,
            );
          }
        }
        return 0;
      }

      case 'browse': {
        const db = new AtlasDb(atlasDir);
        try {
          const sessions = db.browseSessions({
            account: accountFilter,
            source: sourceFilter,
            since: getStr(flags, 'since'),
            until: getStr(flags, 'until'),
            cwd: getStr(flags, 'cwd'),
            limit,
          });
          if (asJson) process.stdout.write(`${JSON.stringify({ sessions }, null, 2)}\n`);
          else if (sessions.length === 0) {
            process.stdout.write('No sessions indexed yet.\n');
          } else {
            for (const s of sessions) {
              process.stdout.write(
                `#${s.id} [${s.accountTag} | ${s.sourceType} | ${s.updatedAt.slice(0, 10)} | turns=${s.turnCount} chapters=${s.chapterCount}] ${s.title}\n`,
              );
            }
          }
        } finally {
          db.close();
        }
        return 0;
      }

      case 'chapters': {
        const sid = Number(positionals[1]);
        if (!Number.isInteger(sid) || sid <= 0) {
          process.stderr.write('Error: `chapters <sessionId>` requires a valid positive integer sessionId.\n');
          return 2;
        }
        const db = new AtlasDb(atlasDir);
        try {
          const meta = db.getSessionMeta(sid);
          if (!meta) {
            process.stderr.write(`Session ${sid} not found.\n`);
            return 1;
          }
          if (accountFilter && meta.accountTag !== accountFilter) {
            process.stderr.write(`Session ${sid} is outside account scope "${accountFilter}".\n`);
            return 1;
          }
          const chapters = db.getSessionChapters(sid);
          if (asJson) process.stdout.write(`${JSON.stringify({ session: meta, chapters }, null, 2)}\n`);
          else {
            process.stdout.write(`Session #${meta.id} [${meta.accountTag} | ${meta.sourceType}]: ${meta.title}\n`);
            for (const ch of chapters) {
              if (ch.chapterIndex > 0) {
                if (ch.transitionKind === 'return') {
                  process.stdout.write(
                    `    <- [return to Chapter ${(ch.revisitsChapterIndex ?? 0) + 1}] Cue: "${ch.transitionCue}"\n`,
                  );
                } else if (ch.transitionKind === 'evolved') {
                  process.stdout.write(`    -> [evolved] Cue: "${ch.transitionCue}"\n`);
                } else {
                  process.stdout.write(`    => [jump] Cue: "${ch.transitionCue}"\n`);
                }
              }
              process.stdout.write(
                `  Chapter ${ch.chapterIndex + 1} [${ch.transitionKind}] (turns ${ch.startTurn}-${ch.endTurn}, ${ch.startedAt}): ${ch.title}\n`,
              );
            }
          }
        } finally {
          db.close();
        }
        return 0;
      }

      case 'stitch': {
        const query = positionals.slice(1).join(' ').trim();
        if (!query) {
          process.stderr.write('Error: `stitch <query>` requires a query string.\n');
          return 2;
        }
        const timeline = await stitchWithAtlas({
          atlasDir,
          options: {
            query,
            account: accountFilter,
            source: sourceFilter,
            since: getStr(flags, 'since'),
            until: getStr(flags, 'until'),
            cwd: getStr(flags, 'cwd'),
            limit,
            revealSecrets,
          },
          modelConfig,
        });
        if (asJson) process.stdout.write(`${JSON.stringify(timeline, null, 2)}\n`);
        else process.stdout.write(formatHandoffMarkdown(timeline));
        return 0;
      }

      case 'export': {
        const query = positionals.slice(1).join(' ').trim();
        if (!query) {
          process.stderr.write('Error: `export <query>` requires a query string.\n');
          return 2;
        }
        const timeline = await stitchWithAtlas({
          atlasDir,
          options: {
            query,
            account: accountFilter,
            source: sourceFilter,
            since: getStr(flags, 'since'),
            until: getStr(flags, 'until'),
            cwd: getStr(flags, 'cwd'),
            limit,
            revealSecrets,
          },
          modelConfig,
        });
        if (asJson) {
          process.stdout.write(
            `${JSON.stringify({ markdown: formatHandoffMarkdown(timeline), timeline }, null, 2)}\n`,
          );
        } else {
          process.stdout.write(formatHandoffMarkdown(timeline));
        }
        return 0;
      }

      case 'show': {
        const sid = Number(positionals[1]);
        if (!Number.isInteger(sid) || sid <= 0) {
          process.stderr.write('Error: `show <sessionId>` requires a positive integer sessionId.\n');
          return 2;
        }
        const rangeRaw = getStr(flags, 'turns') ?? '0-40';
        const m = rangeRaw.match(/^(\d+)-(\d+)$/);
        if (!m) {
          process.stderr.write('Error: `--turns` must look like `0-40`.\n');
          return 2;
        }
        const startTurn = Number(m[1]);
        const endTurn = Number(m[2]);
        const db = new AtlasDb(atlasDir);
        try {
          const meta = db.getSessionMeta(sid);
          if (!meta) {
            process.stderr.write(`Session ${sid} not found.\n`);
            return 1;
          }
          if (accountFilter && meta.accountTag !== accountFilter) {
            process.stderr.write(`Session ${sid} is outside account scope "${accountFilter}".\n`);
            return 1;
          }
          const turns = db.getTurnWindow(sid, startTurn, endTurn, revealSecrets);
          if (asJson) process.stdout.write(`${JSON.stringify({ session: meta, turns }, null, 2)}\n`);
          else {
            process.stdout.write(`Session #${meta.id} [${meta.accountTag} | ${meta.sourceType}]: ${meta.title}\n`);
            for (const t of turns) {
              const body = revealSecrets ? t.content : redactText(t.content).text;
              process.stdout.write(`\n--- turn ${t.turnIndex} (${t.role}, ${t.timestamp}) ---\n${body}\n`);
            }
          }
        } finally {
          db.close();
        }
        return 0;
      }

      case 'ask': {
        const question = positionals.slice(1).join(' ').trim();
        if (!question) {
          process.stderr.write('Error: `ask <question>` requires a question.\n');
          return 2;
        }
        const cfg = modelConfig ?? { provider: 'ollama', endpoint: 'http://127.0.0.1:11434' };
        const res = await askWithLocalModel({
          atlasDir,
          question,
          account: accountFilter,
          modelConfig: cfg,
        });
        if (asJson) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        else process.stdout.write(`${res.answer}\n`);
        return 0;
      }

      case 'stats': {
        const db = new AtlasDb(atlasDir);
        try {
          const stats = db.getStats(accountFilter);
          if (asJson) process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
          else {
            process.stdout.write(
              `ChatAtlas Stats: sources=${stats.totalSources}, sessions=${stats.totalSessions}, chapters=${stats.totalChapters}, turns=${stats.totalTurns}, redactedTurns=${stats.secretBearingTurns}, embeddedChapters=${stats.embeddedChapters}\n`,
            );
            for (const a of stats.byAccount) {
              process.stdout.write(`  account=${a.accountTag}: sessions=${a.sessions}, turns=${a.turns}\n`);
            }
            for (const s of stats.bySource) {
              process.stdout.write(`  source=${s.sourceType}: sessions=${s.sessions}, turns=${s.turns}\n`);
            }
          }
        } finally {
          db.close();
        }
        return 0;
      }

      case 'doctor': {
        const report = await runDoctor({ atlasDir, modelConfig });
        if (asJson) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        else {
          process.stdout.write(
            `ChatAtlas Doctor: ok=${report.ok}, node=${report.nodeVersion}, fts5=${report.fts5Ok}, db=${report.dbPath}, sessions=${report.stats.totalSessions}, chapters=${report.stats.totalChapters}\n`,
          );
        }
        return report.ok ? 0 : 1;
      }

      case 'mcp': {
        await startMcpServer({ atlasDir, lockedScope: getStr(flags, 'scope') });
        return 0;
      }

      default:
        process.stderr.write(`Error: unknown command "${cmd}". Run \`chatatlas --help\`.\n`);
        return 2;
    }
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

void main().then((code) => {
  process.exitCode = code;
});
