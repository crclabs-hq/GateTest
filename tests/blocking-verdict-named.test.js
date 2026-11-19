'use strict';
// KI 147 (2026-11-18/19, Merjax #9119 scan 6907, sazvy #7802 and #9074): a red
// hosted verdict said "1 blocking finding in this change" and named nothing, so
// the author had to ask a human which finding blocked. PR 9191 named the first
// blocker when a finding list exists. This file pins the invariant on EVERY
// surface a red verdict reaches (GitHub commit status, the Merjax commit status
// and gate_runs summary, the PR comment on both hosts) and for EVERY input shape
// a failing verdict can come from, including the two with no finding list (a
// legacy module that only reports `failed`, and an engine BLOCKED gate status):
// a red verdict always names what blocked, or says in words that it cannot.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { computeGateVerdict, diffScopeLead } = require('../website/app/lib/gate-verdict.js');
const { buildDescription, buildMarkdownComment } = require('../website/app/lib/github-callback.js');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback.js');

const LONG = 'apps/web/src/features/billing/components/subscription-management/SubscriptionManagementPanel.tsx';
const RULE = 'secrets:aws-key';
const registry = (extra = {}) => ({
  status: 'complete', totalIssues: 1, duration: 1000,
  modules: [{ name: 'secrets', status: 'failed', checks: 1, issues: 1, duration: 5 }],
  findings: [{ rule: RULE, module: 'secrets', severity: 'error', blocking: true, file: LONG, line: 4123, message: 'AWS key', inDiff: true }],
  findingSummary: { total: 1, blocking: 1, softErrors: 0, warnings: 0, info: 0 },
  changedFiles: 3,
  ...extra,
});
const wholeRepo = () => { const r = registry(); delete r.changedFiles; return r; };
const diffScoped = () => registry({ engineMeta: { diffScope: { scope: 'diff', changedFiles: 9999, sentence: 'Diff-scoped: 9999 of 9999 files read (the changed ones and their importers)' } } });

// Every input shape a failing verdict comes from, with the token each surface must carry.
const RED = {
  'registry finding in the change': { scan: registry(), token: RULE },
  'registry finding, base unknown (whole repo)': { scan: wholeRepo(), token: RULE },
  'registry finding, diff-scoped, longest lead': { scan: diffScoped(), token: RULE },
  'legacy checks': {
    scan: { status: 'complete', totalIssues: 1, duration: 5, modules: [{ name: 'secrets', checks: [{ name: RULE, severity: 'error', passed: false, file: 'src/a.js', line: 3, message: 'AWS key' }] }] },
    token: RULE,
  },
  'legacy module that only reports failed (no finding list)': {
    scan: { status: 'complete', totalIssues: 1, duration: 5, modules: [{ name: 'secrets', status: 'failed' }] },
    token: 'module secrets', commentToken: 'failed module: **secrets**',
  },
  'engine BLOCKED with a failed module (no finding list)': {
    scan: { status: 'complete', totalIssues: 1, duration: 5, modules: [{ name: 'secrets', status: 'failed', checks: 1, issues: 1 }], engineMeta: { gateStatus: 'BLOCKED' } },
    token: 'module secrets', commentToken: 'failed module: **secrets**',
  },
  'engine BLOCKED with no module named (no finding list)': {
    scan: { status: 'complete', totalIssues: 1, duration: 5, modules: [], engineMeta: { gateStatus: 'BLOCKED' } },
    token: 'not named (no finding list', commentToken: 'the blocking finding is not named here',
  },
};

// The four status/summary surfaces, built the way their callers build them.
function surfaces(scan) {
  const v = computeGateVerdict(scan, 'strict');
  return {
    verdict: v,
    'GitHub commit status': buildDescription(scan, 'strict'),
    // website/app/api/scan/worker/tick/route.ts posts exactly this to Merjax.
    'Merjax commit status': `${diffScopeLead(v)}${v.reason || ''}`.slice(0, 140),
    'Merjax gate_runs summary': buildGluecronPayload({ repository: 'o/r', sha: 'a'.repeat(40), scanResult: scan }).summary,
    'GitHub PR comment': buildMarkdownComment('o/r', 'abc1234def', scan, 'https://example.test/scan', 'strict'),
    'Merjax PR comment': buildMarkdownComment('o/r', 'abc1234def', scan, 'https://example.test/scan', 'strict', { webBase: 'https://merjax.example', host: 'gluecron' }),
  };
}

describe('KI 147: a red verdict names what blocked it on every surface', () => {
  for (const [shape, { scan, token, commentToken }] of Object.entries(RED)) {
    it(`${shape}: every surface names it (${token})`, () => {
      const s = surfaces(scan);
      assert.strictEqual(s.verdict.state, 'failure', 'the fixture is a failing verdict');
      assert.ok(s.verdict.blockerHeadline, 'a failing verdict always carries a headline');
      for (const [name, text] of Object.entries(s)) {
        if (name === 'verdict') continue;
        // The comment says it in its own words; the status lines share the verdict's headline.
        const want = name.endsWith('PR comment') && commentToken ? commentToken : token;
        assert.ok(text.includes(want), `${name} must name the blocker (${want}):\n${text.slice(0, 400)}`);
      }
    });
  }

  it('the comment for a red verdict with no finding list says who reported it and that it is unnamed', () => {
    const legacy = surfaces(RED['legacy module that only reports failed (no finding list)'].scan)['GitHub PR comment'];
    assert.match(legacy, /The scan reported a blocking failure without a finding list \(failed module: \*\*secrets\*\*\)/);
    assert.doesNotMatch(legacy, /The engine reported/, 'a legacy result is not the engine gate status');
    const engine = surfaces(RED['engine BLOCKED with a failed module (no finding list)'].scan)['GitHub PR comment'];
    assert.match(engine, /The engine reported the gate BLOCKED without a finding list \(failed module: \*\*secrets\*\*\)/);
  });

  it('the 140-character status cut keeps the rule id with the longest path and the longest diff lead', () => {
    const s = surfaces(diffScoped());
    assert.ok(s['GitHub commit status'].length <= 140 && s['Merjax commit status'].length <= 140);
    assert.ok(s['GitHub commit status'].startsWith(RULE), 'the GitHub status leads with the blocker');
  });

  it('control: a passing verdict carries no headline and names nothing as blocking', () => {
    const clean = { status: 'complete', totalIssues: 0, duration: 5, modules: [{ name: 'secrets', status: 'passed', checks: [] }] };
    const s = surfaces(clean);
    assert.strictEqual(s.verdict.state, 'success');
    assert.strictEqual(s.verdict.blockerHeadline, '');
    assert.deepStrictEqual(s.verdict.blockedModules, []);
    for (const [name, text] of Object.entries(s)) {
      if (name === 'verdict') continue;
      assert.doesNotMatch(text, /no finding list|### Blocking/, `${name} must not describe a block on a pass`);
    }
  });

  it('control: pre-existing blockers on an attributed change do not fail and get no headline', () => {
    const pre = registry();
    pre.findings[0].inDiff = false;
    const v = computeGateVerdict(pre, 'strict');
    assert.strictEqual(v.state, 'success');
    assert.strictEqual(v.blockerHeadline, '');
  });
});
