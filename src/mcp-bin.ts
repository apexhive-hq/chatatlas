#!/usr/bin/env node
import { resolveAtlasDir } from './constants.js';
import { startMcpServer } from './mcp.js';

function parseMcpArgs(argv: string[]): { atlasDir: string; lockedScope?: string } {
  let atlas: string | undefined;
  let scope: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--atlas' && argv[i + 1]) {
      atlas = argv[i + 1];
      i += 1;
    } else if (arg === '--scope' && argv[i + 1]) {
      scope = argv[i + 1];
      i += 1;
    }
  }
  return { atlasDir: resolveAtlasDir(atlas), lockedScope: scope };
}

void startMcpServer(parseMcpArgs(process.argv.slice(2)));
