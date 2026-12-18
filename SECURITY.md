# Security Policy

`chatatlas` is MIT-licensed local-first software that runs on your own machine. It indexes local AI agent session files and official chat export archives into a single local SQLite database (`atlas.db`).

## Threat Model & Guardrails

- **No account credentials or cookies required.** `chatatlas` never asks for AI platform passwords, session cookies, or remote scrape tokens. It reads local agent logs read-only and ingests user-supplied official export files (`.json` / `.zip` / `.md` / `.jsonl`).
- **Fail-closed MCP redaction.** Every `stdio` MCP tool (`atlas_search`, `atlas_stitch_topic`, `atlas_get_turns`, `atlas_export_handoff`, `atlas_list_sources`) strips API tokens, JWTs, `Authorization` / `Cookie` headers, URL userinfo, PEM private keys, and host home paths before returning output. MCP exposes no `--reveal-secrets` option.
- **Explicit local-only secret reveal.** Raw secret recovery requires running `chatatlas show --reveal-secrets` locally.
- **Hard `--scope` isolation.** Starting `chatatlas mcp --scope company` locks every query to that account tag, preventing callers from crossing account boundaries (for example into `personal` history).
- **Loopback-only local model bindings.** Local LLM endpoints (`--endpoint`) reject non-loopback hosts unless `--allow-remote` is passed explicitly.
- **Zip-slip & archive size limits.** Built-in `.zip` import rejects `..` or absolute entry paths and bounds entry counts and decompressed file sizes (`32 MiB` max).

## Reporting a Vulnerability

Please report security issues privately to ApexHive Labs at `apexhive.hq@proton.me` with your Node.js version, `chatatlas --version`, and reproduction steps (avoid including live secrets or real chat logs).
