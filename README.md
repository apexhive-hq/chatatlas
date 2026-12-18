# chatatlas

[![CI](https://github.com/apexhive-hq/chatatlas/actions/workflows/ci.yml/badge.svg)](https://github.com/apexhive-hq/chatatlas/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/chatatlas)](https://www.npmjs.com/package/chatatlas)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Local-first unified search, `A -> B -> C -> A` topic chaptering & stitching, and zero-leak `stdio` MCP server across AI chats, coding agents, and multiple accounts.

Built for **Node.js `>= 24.0.0`** with zero runtime npm dependencies (`node:sqlite` + FTS5 + `node:zlib`).

## Why `chatatlas`?

- **Exact coordinates every time**: Marks every hit with `[account | platform/agent | workspace | date | session & turn range]`.
- **No passwords or cookies needed**: Reads local agent logs (`claude-code`, `codex-cli`, `antigravity`, `cursor`, Markdown, JSONL) read-only and ingests per-account export folders or `.zip` files (`chatgpt-export`, `claude-export`, `gemini-takeout`, `grok-export`) with SHA-256 deduplication.
- **`A -> B -> C -> A` Topic Stitching & Evolution Markers**: Segments long mixed threads into topical chapters automatically, records how topics evolved (`start`, `evolved`, `jump`, `return` + turning-point cue), reconstructs interleaved threads, folds unrelated middle chapters, and exports clean handoff bundles.
- **Fuzzy partial clues + optional local models**: Matches 1-2 partial Latin or CJK clues out of the box with zero GPU; optionally binds to local Ollama or LM Studio (`127.0.0.1`) for vector semantic fusion and zero-cloud `ask` summaries.
- **Two-stage low-token MCP + fail-closed redaction**: Exposes a `stdio` MCP server with `--scope <account>` isolation and automatic API-key/cookie/home-path redaction; unmasked local viewing requires explicit `--reveal-secrets` in the local CLI.

## Quick Start

```bash
npx -y chatatlas --demo
npx -y chatatlas --help
```

Or initialize your local atlas and start indexing:

```bash
chatatlas init
chatatlas sync
chatatlas import ./exports/company-chatgpt.zip --account company
chatatlas search "webhook replay nonce" --account company
chatatlas stitch "webhook replay" --account company
```

Run from source:

```bash
git clone https://github.com/apexhive-hq/chatatlas.git
cd chatatlas
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck && pnpm run build:prod
node dist/src/cli.js --demo
```

## CLI

```
chatatlas 1.0.0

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
  --source <type>            Source format: claude-code|codex-cli|antigravity|cursor|chatgpt-export|claude-export|gemini-takeout|grok-export|markdown-dir|jsonl-generic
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
```

## MCP Configuration (`stdio`, Scope-Locked)

```json
{
  "mcpServers": {
    "chatatlas-company": {
      "command": "npx",
      "args": ["-y", "chatatlas", "mcp", "--scope", "company"]
    }
  }
}
```

Tools exposed:
- `atlas_list_sources`
- `atlas_search`
- `atlas_stitch_topic`
- `atlas_chapters`
- `atlas_get_turns`
- `atlas_export_handoff`

See [`SECURITY.md`](SECURITY.md) for the security boundary and [`CHANGELOG.md`](CHANGELOG.md) for release notes.

## Development & Tests

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm run build:prod
pnpm test
pnpm run test:e2e
```

## License

MIT. See [`LICENSE`](LICENSE).
