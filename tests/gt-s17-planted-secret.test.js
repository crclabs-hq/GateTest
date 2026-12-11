'use strict';
/**
 * GT-S.17 acceptance: plant an Anthropic key, a GitHub token and a Stripe key into every
 * outbound surface (model prompt, log line, telemetry record, Sentry event, fix-PR body,
 * transcript export), capture what leaves each one at its transport, and assert no planted
 * secret appears. Positive control first: each plant is a shape the canonical redactor
 * recognises, so a silent capture cannot pass for a clean one.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { containsSecretShape } = require('../src/core/redact');
const { callModel, untrusted } = require('../src/core/ai-gateway');
const { loggedFailure } = require('../website/app/lib/api-error');
const scanTelemetry = require('../src/core/scan-telemetry');
const { scrubEvent } = require('../website/app/lib/sentry-scrubber');
const { proposeDraftPr } = require('../website/app/lib/medic/propose');
const chatlog = require('../scripts/lib/chatlog');

const j = (...p) => p.join('');
const PLANTED = Object.freeze({
  anthropic: j('sk', '-ant-api03-', 'Pl4nt3dAnthr0picK3y0123456789abcd'),
  github: j('ghp', '_', 'Pl4nt3dGithubT0ken0123456789abcdef01'),
  stripe: j('sk', '_live_', 'Pl4nt3dStr1peK3y0123456789abcd'),
});
const ALL = Object.values(PLANTED);
const TEXT = `keys ${PLANTED.anthropic} ${PLANTED.github} ${PLANTED.stripe} end`;

function assertClean(label, captured) {
  assert.ok(captured && captured.length > 0, `${label}: nothing was captured, the probe is blind`);
  for (const secret of ALL) assert.equal(captured.includes(secret), false, `${label} leaked ${secret.slice(0, 8)}...`);
}

describe('GT-S.17 planted secrets: positive control', () => {
  it('every planted shape is recognised by the canonical redactor', () => {
    for (const [name, secret] of Object.entries(PLANTED)) assert.equal(containsSecretShape(secret), true, name);
  });
});

describe('GT-S.17 planted secrets never leave any surface', () => {
  it('model prompt (provider request body)', async () => {
    let body = '';
    const res = await callModel({
      model: 'm', keySource: 'customer', apiKey: j('sk', '-ant-api03-', 'CallerOwnKey0123456789abcdefghij'),
      system: 'review', messages: [{ role: 'user', content: untrusted('file', TEXT) }],
      fetchImpl: async (_u, init) => { body = init.body; return { ok: true, status: 200, text: async () => '{"content":[]}' }; },
    });
    assert.equal(res.ok, true);
    assertClean('prompt', body);
  });

  it('log line (console.error sink)', () => {
    const lines = [];
    const orig = console.error;
    console.error = (...a) => lines.push(a.map(String).join(' '));
    try { loggedFailure('planted', new Error(`upstream said ${TEXT}`)); } finally { console.error = orig; }
    assertClean('log', lines.join('\n'));
  });

  it('telemetry record (JSONL file)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-planted-'));
    const file = path.join(dir, 'scan-findings.jsonl');
    const saved = process.env.GATETEST_NO_TELEMETRY;
    delete process.env.GATETEST_NO_TELEMETRY;
    try {
      const res = scanTelemetry.recordScanFindings({
        gateStatus: 'BLOCKED', duration: 1, suite: 'quick', checks: { errors: 1, warnings: 0 },
        results: [{ module: `mod-${PLANTED.github}`, status: 'failed', errors: 1, warnings: 0, softErrors: 0, checks: [] }],
        suppressedRules: [{ module: 'secrets', ruleKey: `r-${PLANTED.anthropic}`, pattern: PLANTED.stripe }],
      }, { source: 'cli', projectRoot: dir, filePath: file });
      assert.equal(res.recorded, true);
      assertClean('telemetry', fs.readFileSync(file, 'utf8'));
    } finally {
      if (saved !== undefined) process.env.GATETEST_NO_TELEMETRY = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Sentry event (beforeSend scrubber output)', () => {
    const event = scrubEvent({
      message: TEXT, exception: { values: [{ type: 'Error', value: TEXT }] },
      breadcrumbs: [{ message: TEXT }], extra: { note: TEXT }, request: { url: 'https://x.test/', data: TEXT },
    });
    assertClean('sentry', JSON.stringify(event));
  });

  it('fix-PR body (host client request)', async () => {
    const seen = {};
    const client = {
      createBranch: async () => ({ status: 201, data: {} }),
      fetchFileSha: async () => null,
      upsertFile: async (_o, _r, _p, _c, msg) => { seen.commit = msg; return { status: 201, data: {} }; },
      openPullRequest: async (_o, _r, title, body) => { seen.title = title; seen.body = body; return { status: 201, data: { html_url: 'https://example.test/pr/1' } }; },
      webBase: 'https://example.test',
    };
    const res = await proposeDraftPr(
      { client, token: 't', baseSha: 'abc', defaultBranch: 'main' },
      { owner: 'o', repo: 'r', slug: 'o/r' },
      { repoPath: 'f.txt', content: 'a\n', patch: '--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n', branch: 'medic/x/1-fix', title: TEXT, commitMessage: TEXT, body: TEXT },
    );
    assert.equal(res.ok, true);
    assertClean('fix-pr', `${seen.title}\n${seen.commit}\n${seen.body}`);
  });

  it('transcript export (rendered markdown)', () => {
    const md = chatlog.renderChatlog(
      { platform: 'GateTest', account: 'dev@example.com', userName: 'dev', sessionIds: ['s1'] },
      [{ kind: 'user', at: '2026-12-12T00:00:00Z', text: TEXT }, { kind: 'claude', at: '2026-12-12T00:01:00Z', text: TEXT }],
    );
    assertClean('transcript', md);
  });

  it('control: clean text passes through the gateway untouched', async () => {
    let body = '';
    await callModel({
      model: 'm', keySource: 'customer', apiKey: j('sk', '-ant-api03-', 'CallerOwnKey0123456789abcdefghij'),
      messages: [{ role: 'user', content: untrusted('file', 'function add(a, b) { return a + b; }') }],
      fetchImpl: async (_u, init) => { body = init.body; return { ok: true, status: 200, text: async () => '{"content":[]}' }; },
    });
    assert.ok(body.includes('function add(a, b) { return a + b; }'));
  });
});
