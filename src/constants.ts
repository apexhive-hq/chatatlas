import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const PACKAGE_NAME = 'chatatlas';
export const PACKAGE_VERSION = '1.0.0';
export const MCP_NAME = 'io.github.apexhive-hq/chatatlas';

export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 2000;
export const DEFAULT_CHAPTER_TIME_GAP_MS = 30 * 60 * 1000;

export const VALID_SOURCES = [
  'claude-code',
  'codex-cli',
  'antigravity',
  'cursor',
  'chatgpt-export',
  'claude-export',
  'gemini-takeout',
  'grok-export',
  'markdown-dir',
  'jsonl-generic',
] as const;

export const SKIPPED_DIR_SEGMENTS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  'target',
  '.tmp',
  '.cache',
]);

export function resolveAtlasDir(explicitDir?: string): string {
  if (explicitDir && explicitDir.trim()) {
    return resolve(explicitDir.trim());
  }
  const envDir = process.env.CHATATLAS_DIR;
  if (envDir && envDir.trim()) {
    return resolve(envDir.trim());
  }
  return join(homedir(), '.chatatlas');
}
