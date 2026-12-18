import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { segmentSessionIntoChapters } from '../src/chapter.js';
import { AtlasDb } from '../src/db.js';
import { handleMcpRequest } from '../src/mcp.js';
import { finalizeSession } from '../src/parsers/common.js';

const SECRET_CO = 'sk-ant-companydemo1122334455667788';
const SECRET_PER = 'sk-personaldemo998877665544332211';

test('MCP tools redact secrets and strictly enforce --scope isolation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'chatatlas-mcp-'));
  try {
    const db = new AtlasDb(root);
    const co = finalizeSession({
      sourceType: 'claude-code',
      accountTag: 'company',
      externalId: 'mcp-co-1',
      workspaceCwd: '/repo/payments',
      sourcePath: 'mcp-co-1.jsonl',
      turns: [
        { role: 'user', content: `Rotate webhook token ${SECRET_CO} in src/webhook.ts`, timestamp: '2026-12-09T10:00:00Z' },
        { role: 'assistant', content: 'Webhook rotation complete.', timestamp: '2026-12-09T10:02:00Z' },
      ],
    });
    const per = finalizeSession({
      sourceType: 'chatgpt-export',
      accountTag: 'personal',
      externalId: 'mcp-per-1',
      sourcePath: 'conversations.json',
      turns: [
        { role: 'user', content: `Personal webhook backup key ${SECRET_PER}`, timestamp: '2026-12-09T11:00:00Z' },
        { role: 'assistant', content: 'Saved private note.', timestamp: '2026-12-09T11:01:00Z' },
      ],
    });
    assert.ok(co && per);
    const coRes = db.upsertSession(co, segmentSessionIntoChapters(co));
    const perRes = db.upsertSession(per, segmentSessionIntoChapters(per));
    db.close();

    const opts = { atlasDir: root, lockedScope: 'company' };

    const listRes = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, opts);
    assert.equal((listRes?.result as { tools: unknown[] }).tools.length, 6);

    // Caller tries to request account="personal", but lockedScope="company" overrides it
    const searchRes = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'atlas_search', arguments: { query: 'webhook', account: 'personal' } },
      },
      opts,
    );
    const searchText = (searchRes?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
    assert.match(searchText, /company/);
    assert.doesNotMatch(searchText, /personal/);
    assert.doesNotMatch(searchText, new RegExp(SECRET_CO));
    assert.doesNotMatch(searchText, new RegExp(SECRET_PER));

    // Direct sessionId access to personal session is rejected cleanly
    const getPer = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'atlas_get_turns', arguments: { sessionId: perRes.sessionId, startTurn: 0, endTurn: 5 } },
      },
      opts,
    );
    assert.equal((getPer?.result as { isError?: boolean }).isError, true);

    // Direct sessionId access to company session succeeds with redacted secret
    const getCo = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'atlas_get_turns', arguments: { sessionId: coRes.sessionId, startTurn: 0, endTurn: 5 } },
      },
      opts,
    );
    const coText = (getCo?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
    assert.match(coText, /\[REDACTED\]/);
    assert.doesNotMatch(coText, new RegExp(SECRET_CO));

    const handoff = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'atlas_export_handoff', arguments: { query: 'webhook' } },
      },
      opts,
    );
    const handoffText = (handoff?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
    assert.doesNotMatch(handoffText, new RegExp(SECRET_CO));
    assert.doesNotMatch(handoffText, /personal/);

    const chCo = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'atlas_chapters', arguments: { sessionId: coRes.sessionId } },
      },
      opts,
    );
    const chCoText = (chCo?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
    assert.match(chCoText, /"transitionKind": "start"/);
    assert.doesNotMatch(chCoText, new RegExp(SECRET_CO));

    const chPerDenied = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'atlas_chapters', arguments: { sessionId: perRes.sessionId } },
      },
      opts,
    );
    assert.equal((chPerDenied?.result as { isError?: boolean }).isError, true);

    // Verify Content-Length stdio framing against real mcp-bin child
    const binPath = join(import.meta.dirname, '..', 'src', 'mcp-bin.js');
    const framedReq = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params: {} });
    const packet = `Content-Length: ${Buffer.byteLength(framedReq, 'utf8')}\r\n\r\n${framedReq}`;
    const replyRaw = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [binPath, '--atlas', root, '--scope', 'company'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        out += d;
      });
      child.on('error', reject);
      child.on('close', () => resolve(out));
      child.stdin.end(packet);
    });
    assert.match(replyRaw, /^Content-Length: \d+\r\n\r\n\{/);
    assert.match(replyRaw, /"name":"chatatlas"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
