import { PACKAGE_NAME, PACKAGE_VERSION, VALID_SOURCES } from './constants.js';

export function helpText(): string {
  return `${PACKAGE_NAME} ${PACKAGE_VERSION}

Local-first unified search, A -> B -> C -> A topic chaptering & stitching,
and zero-leak stdio MCP server across AI chats, coding agents, and multiple
accounts. Runs offline on Node >= 24 (node:sqlite) with optional local LLM
bindings (Ollama / LM Studio).

Usage:
  chatatlas <command> [options]
  chatatlas --demo
  chatatlas --help
  chatatlas --version

Commands:
  init                       Create atlas DB & auto-discover local agents
  import <path>              Import a local agent dir, export dir, or .zip
  sync                       Re-scan all registered sources incrementally
  search <query>             Tolerant fuzzy search across chapters & accounts
  browse                     Browse sessions by account, platform, and date
  chapters <sessionId>       List auto-segmented chapters in a session
  stitch <query>             Reconstruct A->B->C->A thread with skipped spans
  show <sessionId>           Inspect turns (redacted by default)
  export <query>             Export stitched Markdown handoff bundle
  ask <question>             Query stitched context via a local Ollama/LM model
  stats                      Show account, platform, chapter, and turn totals
  doctor                     Check SQLite FTS5, registered paths, and model
  mcp                        Start stdio MCP server (redacted, scope-lockable)

Options:
  --atlas <dir>              Atlas storage directory (default: ~/.chatatlas)
  --account <tag>            Account label for import or query filtering
  --scope <tag>              Hard lock account scope (for mcp)
  --source <type>            Source format: ${VALID_SOURCES.join('|')}
  --since <iso-date>         Filter sessions/chapters updated on or after date
  --until <iso-date>         Filter sessions/chapters started on or before date
  --cwd <path>               Filter by workspace directory substring
  --turns <start-end>        Turn range for show (default: 0-40)
  --limit <n>                Maximum results (default: 20)
  --no-auto-discover         Skip scanning default home agent dirs during init
  --reveal-secrets           Show unmasked secrets in local CLI (never in MCP)
  --provider <type>          Local model provider: ollama | openai-compat
  --endpoint <url>           Local model URL (default: http://127.0.0.1:11434)
  --model <name>             Local chat model name (for ask)
  --embed-model <name>       Local embedding model name (for sync / search)
  --allow-remote             Explicitly allow non-loopback model endpoint
  --json                     Print structured JSON output
  --demo                     Run self-contained synthetic A->B->C->A walkthrough
  --help, -h                 Show this help
  --version, -v              Show version

Exit codes:
  0   Command succeeded (including empty scan results)
  1   Runtime error or verification failure
  2   Usage error (missing command, invalid flags, or bad target path)
`;
}

export function versionText(): string {
  return PACKAGE_VERSION;
}
