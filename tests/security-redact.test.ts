import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { segmentSessionIntoChapters } from '../src/chapter.js';
import { AtlasDb } from '../src/db.js';
import { validateModelEndpoint } from '../src/local-llm.js';
import { finalizeSession } from '../src/parsers/common.js';
import { redactText } from '../src/redact.js';

test('redacts tokens, auth headers, URI credentials, PEM keys, and user paths while allowing explicit local reveal', () => {
  const sampleSecret = 'sk_live_demo9988776655443322';
  const sampleGh = 'ghp_DemoSecretToken998877665544';
  const samplePath = 'C:\\Users\\alice_dev\\secrets\\.env';
  const sampleInput = [
    `Authorization: Bearer ${sampleSecret}`,
    `Token ${sampleGh}`,
    'DB=postgres://admin:SuperSecretPass9@db.example.invalid:5432/app',
    `Path=${samplePath}`,
  ].join('\n');

  const redacted = redactText(sampleInput);
  assert.ok(!redacted.text.includes(sampleSecret));
  assert.ok(!redacted.text.includes(sampleGh));
  assert.ok(!redacted.text.includes('SuperSecretPass9'));
  assert.ok(!redacted.text.includes('alice_dev'));
  assert.ok(redacted.text.includes('[REDACTED]'));
  assert.ok(redacted.text.includes('<HOME>'));

  const root = mkdtempSync(join(tmpdir(), 'chatatlas-redact-'));
  try {
    const db = new AtlasDb(root);
    const session = finalizeSession({
      sourceType: 'claude-code',
      accountTag: 'company',
      externalId: 'sec-1',
      sourcePath: samplePath,
      turns: [
        { role: 'user', content: `Use key ${sampleSecret} at ${samplePath}`, timestamp: '2026-12-01T00:00:00Z' },
        { role: 'assistant', content: 'Stored safely.', timestamp: '2026-12-01T00:01:00Z' },
      ],
    });
    assert.ok(session);
    const { sessionId } = db.upsertSession(session, segmentSessionIntoChapters(session));

    const safeTurns = db.getTurnWindow(sessionId, 0, 5, false);
    assert.equal(safeTurns[0]?.hasSecrets, true);
    assert.ok(!safeTurns[0]?.content.includes(sampleSecret));
    assert.ok(!safeTurns[0]?.content.includes('alice_dev'));

    const rawTurns = db.getTurnWindow(sessionId, 0, 5, true);
    assert.ok(rawTurns[0]?.content.includes(sampleSecret));
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rejects non-loopback local model endpoints unless allowRemote is true', () => {
  assert.doesNotThrow(() => validateModelEndpoint('http://127.0.0.1:11434'));
  assert.doesNotThrow(() => validateModelEndpoint('http://localhost:1234'));
  assert.throws(() => validateModelEndpoint('https://evil.example.invalid:11434'), /Refusing non-loopback/);
  assert.doesNotThrow(() => validateModelEndpoint('https://evil.example.invalid:11434', true));
});
