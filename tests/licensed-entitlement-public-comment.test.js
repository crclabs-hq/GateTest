'use strict';
// ADR-011 PR C: the free public-repo PR comment never gives a licensed
// module's findings away, says how many it held back, and stays silent when
// there is nothing (D-AL).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const callback = require(path.join(ROOT, 'website/app/lib/github-callback.js'));
const policy = require(path.join(ROOT, 'lib/public-pr-comment.js'));
const { NO_SLOP_GATE_USD_PER_MONTH } = require(path.join(ROOT, 'website/app/lib/no-slop-gate-product.js'));
const ent = require(path.join(ROOT, 'website/app/lib/licensed-entitlement.js'));
const SHA = 'a'.repeat(40);

function finding(over = {}) {
  return {
    id: 'secrets:key', module: 'secrets', rule: 'secrets/hardcoded-key', severity: 'error', confidence: 1,
    blocking: true, file: 'src/a.js', line: 10, message: 'hardcoded API key', inDiff: true, inChangedFile: true, ...over,
  };
}
const SLOP = (n, over = {}) => finding({ id: `noSlop:${n}`, module: 'noSlop', rule: 'no-slop/banned-line', line: 20 + n, message: `slop ${n}`, ...over });
function scan(findings, engineMeta = {}) {
  return {
    status: 'complete', totalIssues: findings.length, duration: 1500,
    modules: [{ name: 'secrets', status: findings.length ? 'failed' : 'passed', checks: 4, issues: findings.length, details: [] }],
    findings, findingSummary: { duplicatesCollapsed: 0, hiddenLowConfidence: 0 }, changedFiles: 2, engine: 'cli',
    engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null, ...engineMeta },
  };
}
const plan = (s) => callback.planPublicPrComment('alice/webapp', SHA, s, 'https://gatetest.io/scan/status', 'advisory', { siteBase: 'https://gatetest.io' });

describe('free public comment: licensed findings are held back', () => {
  it('lists the ordinary finding, not the No-Slop ones, and counts them in the footer with the one price constant', () => {
    const p = plan(scan([finding(), SLOP(1), SLOP(2)]));
    assert.strictEqual(p.action, 'post');
    assert.strictEqual(p.findings.length, 1);
    assert.ok(!p.body.includes('slop 1') && !p.body.includes('noSlop') && !p.body.includes('banned-line'));
    assert.strictEqual(p.heldBack, 2);
    assert.match(p.body, new RegExp(`2 No-Slop Gate findings held back — \\$${NO_SLOP_GATE_USD_PER_MONTH}/mo per org, included in Full and above: https://gatetest\\.io/\\?ref=pr-comment#pricing`));
  });
  it('one held back reads singular', () => {
    assert.match(plan(scan([finding(), SLOP(1)])).body, /1 No-Slop Gate finding held back/);
  });
  it('control: N = 0 -> the footer is the ordinary one, no held-back line', () => {
    const p = plan(scan([finding()]));
    assert.strictEqual(p.heldBack, 0);
    assert.doesNotMatch(p.body, /held back/);
  });
  it('only No-Slop findings (and nothing else): stays quiet, an upsell is not a finding', () => {
    const p = plan(scan([SLOP(1), SLOP(2)]));
    assert.strictEqual(p.action, 'quiet');
    assert.doesNotMatch(p.body, /No-Slop|held back/);
  });
  it('a pre-existing No-Slop finding (not in this change) is not counted as held back', () => {
    const p = plan(scan([finding(), SLOP(1, { inDiff: false, inChangedFile: false })]));
    assert.strictEqual(p.heldBack, 0);
  });
  it('control: a finding whose text mentions no-slop but whose module is not licensed is listed', () => {
    const p = plan(scan([finding({ message: 'no-slop in prose' })]));
    assert.strictEqual(p.findings.length, 1);
  });
  it('heldBackLines is empty for 0 and for a non-count', () => {
    for (const n of [0, -1, 1.5, NaN, undefined]) assert.deepStrictEqual(policy.heldBackLines({ count: n, usd: 49 }), []);
  });
  it('isLicensedFinding is by module id only', () => {
    assert.strictEqual(ent.isLicensedFinding(SLOP(1)), true);
    assert.strictEqual(ent.isLicensedFinding(finding()), false);
    assert.strictEqual(ent.isLicensedFinding(null), false);
  });
});

describe('the not-checked row on a hosted run', () => {
  it('the PR comment says noSlop was not checked on a Quick run and nothing on a Full run', () => {
    const quick = scan([], ent.entitlementMeta('quick', []));
    const full = scan([], ent.entitlementMeta('full', ['noSlop']));
    const q = callback.notCheckedLines(quick, quick.modules).join('\n');
    assert.ok(q.includes('noSlop — not checked (No-Slop Gate, $49/mo per org; included in Full and above)'), q);
    assert.ok(!callback.notCheckedLines(full, full.modules).join('\n').includes('noSlop'));
  });
});
