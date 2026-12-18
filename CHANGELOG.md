# Changelog

## 1.0.0 — 2026-12-17

Initial local MIT release of `chatatlas`.

- Added read-only parsers for local AI coding agents (`claude-code`, `codex-cli`, `antigravity`, `cursor` JSON & `state.vscdb`, `markdown-dir`, `jsonl-generic`) and web AI exports (`chatgpt-export`, `claude-export`, `gemini-takeout`, `grok-export`) including built-in zero-dependency `.zip` ingestion.
- Added fingerprint-based idempotent deduplication (`atlas.db` on `node:sqlite`) so re-syncing avoids duplicate sessions while updating grown live threads.
- Added automatic topic chaptering with evolution transition markers (`start` / `evolved` / `jump` / `return` + turning-point cues) and `A -> B -> C -> A` topic stitching (`stitch` / `export` / `atlas_chapters`) that folds intermediate off-topic intervals and emits clean Markdown handoff bundles with exact `[account | source | workspace | date | turns]` coordinates.
- Added tolerant FTS5 + Latin/CJK unigram+bigram indexing so partial or vague clues still rank cleanly, plus optional loopback Ollama / OpenAI-compatible (LM Studio) hybrid embedding fusion and local `ask` synthesis.
- Added fail-closed secret & host-path redaction across all MCP tools, `--scope <account>` hard boundary enforcement, and explicit local CLI `--reveal-secrets`.
- Security and vulnerability reports: ApexHive Labs `<apexhive.hq@proton.me>`.
