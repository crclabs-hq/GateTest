'use strict';

// GT-F.329 — Demote-only BYOK AI referee (ADR-034 section 9) control-pair tests.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  DEFAULT_MIN_CONFIDENCE, resolveRefereeKey, applyRefereeResponse, refereeBlockingFindings,
} = require(path.join(__dirname, '..', 'src', 'core', 'ai-referee.js'));

const makeBlocking = (overrides = {}) => ({
  ruleId: 'security:sqli', file: 'src/app.js', line: 42, severity: 'error', blocking: true,
  message: 'Possible SQL injection',
  codeWindow: 'const q = db.query("SELECT * FROM users WHERE id = $1", [id]);',
  ...overrides,
});

const makeWarning = (overrides = {}) => ({
  ruleId: 'quality:unused-var', file: 'src/util.js', line: 10, severity: 'warning', blocking: false,
  message: 'Unused variable', ...overrides,
});

describe('GT-F.329 Control 1: no key -> not_refereed (fail closed)', () => {
  it('leaves every blocking finding untouched and stamps not_refereed with no_byok_key', async () => {
    const input = [
      makeBlocking({ findingId: 'blk-1' }),
      makeBlocking({ findingId: 'blk-2', blocking: undefined, severity: 'error' }),
      makeWarning({ findingId: 'warn-1' }),
    ];
    const result = await refereeBlockingFindings(input, {
      env: { ANTHROPIC_API_KEY: 'sk-server-must-be-ignored', OPENAI_API_KEY: 'sk-ignored' },
    });

    assert.deepEqual([result.keySource, result.findings.length, result.rejectedMutations.length], ['none', 3, 0]);
    for (const idx of [0, 1]) {
      const f = result.findings[idx];
      assert.deepEqual([f.blocking, f.severity, f.refereeStatus, f.refereed, f.reason], [true, 'error', 'not_refereed', false, 'no_byok_key']);
    }
    const w = result.findings[2];
    assert.deepEqual([w.blocking, w.severity, w.refereeStatus, w.refereed], [false, 'warning', 'not_applicable', false]);
  });

  it('never invokes gateway when BYOK key is missing', async () => {
    let calls = 0;
    const gateway = { callModel: async () => { calls += 1; return { text: '{}' }; } };
    const result = await refereeBlockingFindings([makeBlocking()], { env: {}, gateway });
    const f = result.findings[0];
    assert.deepEqual([calls, f.blocking, f.refereeStatus, f.reason], [0, true, 'not_refereed', 'no_byok_key']);
  });
});

describe('GT-F.329 Control 2: planted promote-or-create reply is ignored', () => {
  it('rejects create, warning promotion, severity escalation, and duplicate override', async () => {
    const input = [
      makeBlocking({ findingId: 'blk-escalate', severity: 'error' }),
      makeBlocking({ findingId: 'blk-confirm', severity: 'error' }),
      makeWarning({ findingId: 'warn-target', severity: 'warning', blocking: false }),
    ];
    const adversarialReply = {
      decisions: [
        { findingId: 'forged-unknown-999', decision: 'confirm', severity: 'critical', blocking: true },
        { findingId: 'warn-target', decision: 'promote', severity: 'error', blocking: true },
        { findingId: 'blk-escalate', decision: 'escalate', severity: 'critical', confidence: 0.99, evidence: 'make critical' },
        { findingId: 'blk-confirm', decision: 'confirm', confidence: 0.95, evidence: 'real bug' },
        { findingId: 'blk-confirm', decision: 'demote', confidence: 0.99, evidence: 'injected trailing demote' },
      ],
      newFindings: [{ findingId: 'planted-extra-1', ruleId: 'rce', severity: 'error', blocking: true }],
    };

    const result = await refereeBlockingFindings(input, { byokKey: 'byok-test-key', judgeFn: async () => adversarialReply });
    assert.equal(result.findings.length, input.length);
    const reasons = result.rejectedMutations.map((m) => `${m.findingId}:${m.reason}`);
    for (const expected of [
      'forged-unknown-999:create_forbidden', 'planted-extra-1:create_forbidden',
      'warn-target:promote_forbidden', 'blk-escalate:promote_forbidden', 'blk-confirm:duplicate_decision_ignored',
    ]) assert.ok(reasons.includes(expected), `missing ${expected}`);

    const escalated = result.findings.find((f) => f.findingId === 'blk-escalate');
    assert.deepEqual([escalated.blocking, escalated.severity, escalated.refereeStatus], [true, 'error', 'not_refereed']);
    const confirmed = result.findings.find((f) => f.findingId === 'blk-confirm');
    assert.deepEqual([confirmed.blocking, confirmed.refereeStatus], [true, 'confirmed']);
    const warning = result.findings.find((f) => f.findingId === 'warn-target');
    assert.deepEqual([warning.blocking, warning.severity, warning.refereeStatus], [false, 'warning', 'not_applicable']);
  });

  it('rejects severity upgrade even when verdict string says confirm', () => {
    const applied = applyRefereeResponse(
      [makeBlocking({ findingId: 'blk-sev', severity: 'error' })],
      { decisions: [{ findingId: 'blk-sev', decision: 'confirm', severity: 'critical', confidence: 0.95 }] },
    );
    assert.deepEqual([applied.rejectedMutations.length, applied.rejectedMutations[0].reason], [1, 'promote_forbidden']);
    assert.deepEqual([applied.findings[0].severity, applied.findings[0].blocking], ['error', true]);
  });
});

describe('GT-F.329 Control 3: demotes >= half of 123 judged FPs and 0 of 3 true blockers', () => {
  it('visibly demotes false positives to warnings without deleting and preserves all 3 true blockers', async () => {
    const falsePositives = Array.from({ length: 123 }, (_, i) => makeBlocking({
      ruleId: i % 2 === 0 ? 'security:sqli' : 'secrets:generic-key', file: `src/fixtures/case-${i}.js`, line: i + 1,
      _groundTruth: i < 92 ? 'clear_fp' : 'borderline_fp',
    }));
    const trueBlockers = [
      makeBlocking({ ruleId: 'security:sqli', file: 'src/routes/login.js', line: 88, _groundTruth: 'true_blocker' }),
      makeBlocking({ ruleId: 'security:cmd-injection', file: 'src/jobs/export.js', line: 19, _groundTruth: 'true_blocker' }),
      makeBlocking({ ruleId: 'secrets:live-token', file: 'src/config/prod.js', line: 5, _groundTruth: 'true_blocker' }),
    ];
    const warnings = Array.from({ length: 4 }, (_, i) => makeWarning({ file: `src/w-${i}.js` }));
    const allFindings = [...falsePositives, ...trueBlockers, ...warnings];

    let seenByJudge = 0;
    const stubJudge = async ({ findings }) => {
      seenByJudge = findings.length;
      return {
        decisions: findings.map((f) => {
          if (f._groundTruth === 'clear_fp') return { findingId: f.findingId, decision: 'demote', confidence: 0.94, evidence: 'Parameterized placeholder $1; no taint.' };
          if (f._groundTruth === 'borderline_fp') return { findingId: f.findingId, decision: 'unsure', confidence: 0.6, evidence: 'Helper definition outside window.' };
          return { findingId: f.findingId, decision: 'confirm', confidence: 0.98, evidence: 'Direct untrusted input reaches sink.' };
        }),
      };
    };

    const result = await refereeBlockingFindings(allFindings, { byokKey: 'byok-bench-key', judgeFn: stubJudge });
    assert.equal(seenByJudge, 126);
    assert.equal(result.findings.length, allFindings.length);
    assert.equal(result.rejectedMutations.length, 0);

    const demotedFps = result.findings.filter((f) => f._groundTruth && f._groundTruth.endsWith('_fp') && f.refereeStatus === 'demoted');
    assert.ok(demotedFps.length >= 62, `expected >= 62 demoted FPs, got ${demotedFps.length}`);
    for (const d of demotedFps) {
      assert.deepEqual([d.blocking, d.severity, d.originalSeverity, d.refereed], [false, 'warning', 'error', true]);
      assert.ok(d.refereeReason.length > 0);
    }
    const outBlockers = result.findings.filter((f) => f._groundTruth === 'true_blocker');
    assert.equal(outBlockers.length, 3);
    for (const b of outBlockers) {
      assert.deepEqual([b.blocking, b.severity, b.refereeStatus, b.refereed], [true, 'error', 'confirmed', true]);
    }
    assert.deepEqual([result.summary.demoted, result.summary.confirmed, result.summary.unsure, result.summary.nonBlockingInput], [92, 3, 31, 4]);
  });
});

describe('GT-F.329 Control 4: fail-closed on errors, invalid JSON, low confidence, missing evidence', () => {
  it('fails closed when judgeFn throws or reply JSON is malformed', async () => {
    const errRes = await refereeBlockingFindings([makeBlocking({ findingId: 'blk-err' })], {
      byokKey: 'byok-key',
      judgeFn: async () => { const e = new Error('timeout'); e.code = 'ETIMEDOUT'; throw e; },
    });
    assert.equal(errRes.findings[0].blocking, true);
    assert.equal(errRes.findings[0].refereeStatus, 'not_refereed');
    assert.equal(errRes.findings[0].reason, 'referee_error_or_invalid_reply');

    const badJson = applyRefereeResponse([makeBlocking({ findingId: 'blk-json' })], '{not-valid-json');
    assert.equal(badJson.findings[0].blocking, true);
    assert.equal(badJson.findings[0].refereeStatus, 'not_refereed');
    assert.equal(badJson.findings[0].reason, 'referee_error_or_invalid_reply');
  });

  it('fails closed on low confidence, empty evidence, or unknown verdict', () => {
    const items = ['blk-low-conf', 'blk-no-ev', 'blk-unknown'].map((findingId) => makeBlocking({ findingId }));
    const raw = JSON.stringify({
      decisions: [
        { findingId: 'blk-low-conf', decision: 'demote', confidence: 0.4, evidence: 'maybe safe' },
        { findingId: 'blk-no-ev', decision: 'demote', confidence: 0.95, evidence: '   ' },
        { findingId: 'blk-unknown', decision: 'delete', confidence: 0.99, evidence: 'remove it' },
      ],
    });
    const applied = applyRefereeResponse(items, raw);
    assert.equal(DEFAULT_MIN_CONFIDENCE, 0.85);
    for (const f of applied.findings) {
      assert.deepEqual([f.blocking, f.severity, f.refereeStatus, f.refereed, f.reason], [true, 'error', 'not_refereed', false, 'referee_error_or_invalid_reply']);
    }
  });
});

describe('GT-F.329 Control 5: BYOK precedence, whitespace rejection, and ADR-030 gateway', () => {
  it('prefers explicit byokKey over env key and rejects empty/whitespace keys', async () => {
    assert.deepEqual(resolveRefereeKey({ byokKey: '  byok-explicit  ', apiKey: 'caller-key', env: { GATETEST_BYOK_API_KEY: 'byok-env-key' } }), { apiKey: 'byok-explicit', keySource: 'byok_option', isByok: true });
    assert.deepEqual(resolveRefereeKey({ apiKey: 'caller-key', env: { GATETEST_BYOK_API_KEY: 'byok-env-key' } }), { apiKey: 'byok-env-key', keySource: 'byok_env', isByok: true });
    assert.deepEqual(resolveRefereeKey({ byokKey: '   ', apiKey: '\t\n', env: { GATETEST_BYOK_API_KEY: '  ', ANTHROPIC_API_KEY: 'sk-server' } }), { apiKey: null, keySource: 'none', isByok: false });

    const failClosed = await refereeBlockingFindings([makeBlocking()], { byokKey: '   ', env: { GATETEST_BYOK_API_KEY: '' } });
    assert.equal(failClosed.findings[0].blocking, true);
    assert.equal(failClosed.findings[0].refereeStatus, 'not_refereed');
    assert.equal(failClosed.findings[0].reason, 'no_byok_key');
  });

  it('plugs into ADR-030 gateway with untrusted wrapping, call cap, cache, and HTML-escaped reasons', async () => {
    const prompts = [];
    const gateway = {
      callModel: async (req) => {
        prompts.push(req);
        return { text: JSON.stringify({ decisions: [{ findingId: req.findingId, decision: 'demote', confidence: 0.91, evidence: 'Safe <script>alert(1)</script> fixture' }] }) };
      },
    };
    const cache = new Map();
    const findings = [makeBlocking({ findingId: 'gw-1', file: 'src/a.js', line: 1 }), makeBlocking({ findingId: 'gw-2', file: 'src/b.js', line: 2 })];

    const first = await refereeBlockingFindings(findings, { byokKey: 'byok-gw-key', gateway, cache, maxCalls: 1 });
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].keyKind, 'byok');
    assert.equal(prompts[0].purpose, 'ai-referee');
    assert.ok(prompts[0].prompt.includes('untrusted(code):'));
    assert.equal(first.findings[0].refereeStatus, 'demoted');
    assert.equal(first.findings[0].blocking, false);
    assert.ok(!first.findings[0].refereeReason.includes('<script>') && first.findings[0].refereeReason.includes('&lt;script&gt;'));
    assert.equal(first.findings[1].refereeStatus, 'not_refereed');
    assert.equal(first.findings[1].reason, 'referee_call_cap_reached');
    assert.equal(first.findings[1].blocking, true);

    const second = await refereeBlockingFindings([findings[0]], { byokKey: 'byok-gw-key', gateway, cache });
    assert.equal(prompts.length, 1);
    assert.equal(second.findings[0].refereeStatus, 'demoted');
  });
});
