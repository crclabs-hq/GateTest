'use strict';
/**
 * Control-pair tests for GT-S.12 unified single-read standing + demotion evaluator.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const { createStandingEvaluator, formatNotCheckedLine } = require(
  path.join(ROOT, 'src', 'core', 'standing-ledger-eval.js'),
);

const BASE_LEDGER = {
  schemaVersion: 1,
  rules: [
    { ruleId: 'quality:noisy-style', module: 'codeQuality', n: 50, tp: 41, fp: 9, lowerBound: 0.72, controlPair: true, standing: 'unproven' },
    { ruleId: 'ci-security:proven-pin', module: 'ciSecurity', n: 120, tp: 120, fp: 0, lowerBound: 0.97, controlPair: true, standing: 'proven' },
    { ruleId: 'lint:mid-band-rule', module: 'lint', n: 60, tp: 56, fp: 4, lowerBound: 0.88, controlPair: true, standing: 'warning' },
    { ruleId: 'secrets:custom-token', module: 'secrets', n: 30, tp: 22, fp: 8, lowerBound: 0.55, controlPair: true, standing: 'warning' },
    { ruleId: 'security:sql-injection', module: 'liveSqlInjection', n: 30, tp: 23, fp: 7, lowerBound: 0.62, controlPair: true, standing: 'warning' },
    { ruleId: 'dependencies:typosquat', module: 'dependencies', n: 25, tp: 19, fp: 6, lowerBound: 0.58, controlPair: true, standing: 'warning' },
  ],
};

describe('Control 1: rule below 0.80 bar is not_checked and printed with reason', () => {
  it('marks non-protected rule (0.72 < 0.80) as not_checked, never passed, with explicit reason', () => {
    const ev = createStandingEvaluator({ standingLedger: BASE_LEDGER });
    const d = ev.resolveRuleDecision('quality:noisy-style', 'error');
    assert.equal(d.state, 'not_checked');
    assert.equal(d.band, 'not_checked');
    assert.equal(d.blocking, false);
    assert.equal(d.passed, false);
    assert.equal(d.severity, 'info');
    assert.match(d.reason, /0\.72\s*<\s*0\.80/);
    assert.match(d.printedReason, /\[NOT CHECKED\].*quality:noisy-style.*0\.72\s*<\s*0\.80/);
    assert.equal(formatNotCheckedLine(d), d.printedReason);
  });

  it('applyStandingToFindings collects not_checked items and printedReasons without silencing', () => {
    const ev = createStandingEvaluator({ standingLedger: BASE_LEDGER });
    const out = ev.applyStandingToFindings([
      { ruleId: 'quality:noisy-style', severity: 'error', file: 'src/a.js', line: 12 },
    ]);
    assert.equal(out.counts.notChecked, 1);
    assert.equal(out.counts.blocking, 0);
    assert.equal(out.counts.passed, 0);
    assert.equal(out.findings[0].state, 'not_checked');
    assert.equal(out.findings[0].passed, false);
    assert.equal(out.notChecked.length, 1);
    assert.match(out.printedReasons[0], /0\.72\s*<\s*0\.80/);
  });
});

describe('Control 2: proven rule above 0.95 bar stays blocking', () => {
  it('retains error severity and blocking=true for lowerBound 0.97', () => {
    const ev = createStandingEvaluator({ standingLedger: BASE_LEDGER });
    const d = ev.resolveRuleDecision('ci-security:proven-pin', 'error');
    assert.equal(d.state, 'blocking');
    assert.equal(d.band, 'blocking');
    assert.equal(d.blocking, true);
    assert.equal(d.passed, false);
    assert.equal(d.severity, 'error');
    assert.match(d.standingReason, /0\.97\s*>=\s*0\.95/);
  });

  it('evaluates real committed rule-standing.json accurately across all three bands', () => {
    const ev = createStandingEvaluator();
    assert.equal(ev.ledgerStatus, 'ok');
    assert.equal(ev.stats().ledgerReads, 1);
    const proven = ev.resolveRuleDecision('ci-security:tag-pin', 'error');
    const mid = ev.resolveRuleDecision('dockerfile:apt-split', 'error');
    const realBelow = ev.resolveRuleDecision('a11y:input-label', 'error');
    // GT-S.14: the committed bound moves as corpus verdicts land (0.2236 at 2 judged, 0.7008 at 9 judged, 0 FP).
    // The 0.2236 row is evaluated from a fixture below; the committed value is pinned against the real ledger.
    const twoJudged = { schemaVersion: 1, rules: [{ ruleId: 'a11y:input-label', module: 'accessibility', n: 2, tp: 2, fp: 0, lowerBound: 0.2236, controlPair: true, standing: 'unproven' }] };
    const below = createStandingEvaluator({ standingLedger: twoJudged }).resolveRuleDecision('a11y:input-label', 'error');
    const protectedInj = ev.resolveRuleDecision('ci-security:shell-injection', 'error');
    assert.equal(proven.blocking, true);
    assert.equal(proven.state, 'blocking');
    assert.equal(mid.blocking, false);
    assert.equal(mid.state, 'advisory');
    assert.equal(mid.severity, 'warning');
    assert.equal(below.blocking, false);
    assert.equal(below.state, 'not_checked');
    assert.match(below.reason, /0\.2236\s*<\s*0\.80/);
    const ledgerRow = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8')).rules
      .find((r) => r.ruleId === 'a11y:input-label');
    assert.equal(ledgerRow.lowerBound, 0.7008);
    assert.equal(realBelow.state, 'not_checked');
    assert.equal(realBelow.blocking, false);
    assert.match(realBelow.reason, /0\.7008\s*<\s*0\.80/);
    assert.equal(protectedInj.state, 'advisory');
    assert.equal(protectedInj.severity, 'warning');
    assert.equal(protectedInj.protectedFamily, 'injection');
  });
});

describe('Control 3: 0.80..0.95 band, telemetry demotion, and protected family floor', () => {
  it('runs 0.88 lowerBound and unproven rules as advisory warnings', () => {
    const ev = createStandingEvaluator({ standingLedger: BASE_LEDGER });
    const mid = ev.resolveRuleDecision('lint:mid-band-rule', 'error');
    const unknown = ev.resolveRuleDecision('custom:unseen-rule', 'error');
    assert.equal(mid.state, 'advisory');
    assert.equal(mid.blocking, false);
    assert.equal(mid.severity, 'warning');
    assert.match(mid.standingReason, /0\.88/);
    assert.equal(unknown.state, 'advisory');
    assert.equal(unknown.blocking, false);
    assert.equal(unknown.severity, 'warning');
    assert.match(unknown.standingReason, /unproven/i);
  });

  it('demotes a proven 0.97 rule to advisory warning when listed in demotionMap', () => {
    const ev = createStandingEvaluator({
      standingLedger: BASE_LEDGER,
      demotionMap: {
        demotions: {
          'ci-security:proven-pin': { from: 'error', to: 'warning', reason: 'silenced 28% in field', silencedRate: 0.28, sampleSize: 90 },
        },
      },
    });
    const d = ev.resolveRuleDecision('ci-security:proven-pin', 'error');
    assert.equal(d.state, 'advisory');
    assert.equal(d.blocking, false);
    assert.equal(d.severity, 'warning');
    assert.equal(d.demoted, true);
    assert.equal(d.demotedBy.silencedRate, 0.28);
    assert.match(d.standingReason, /demoted/i);
  });

  it('floors protected families (secrets, injection, supply-chain) at warning even below 0.80', () => {
    const ev = createStandingEvaluator({ standingLedger: BASE_LEDGER });
    const sec = ev.resolveRuleDecision('secrets:custom-token', 'error');
    const inj = ev.resolveRuleDecision('security:sql-injection', 'error');
    const sup = ev.resolveRuleDecision('dependencies:typosquat', 'error');
    for (const [d, fam] of [[sec, 'secrets'], [inj, 'injection'], [sup, 'supply-chain']]) {
      assert.equal(d.state, 'advisory');
      assert.equal(d.blocking, false);
      assert.equal(d.passed, false);
      assert.equal(d.severity, 'warning');
      assert.equal(d.protectedFamily, fam);
      assert.match(d.standingReason, new RegExp(fam));
    }
  });
});

describe('Control 4: read-once invariant and fail-closed missing/corrupt ledger', () => {
  it('reads the ledger file exactly once across 1,000+ finding evaluations', () => {
    const tmp = makeTempDir('gt-s12-readonce-');
    const ledgerPath = path.join(tmp, 'ledger.json');
    fs.writeFileSync(ledgerPath, JSON.stringify(BASE_LEDGER));
    let fsReads = 0;
    const ev = createStandingEvaluator({
      standingLedger: ledgerPath,
      readFile: (p, enc) => { fsReads += 1; return fs.readFileSync(p, enc); },
    });
    const batch = Array.from({ length: 1000 }, (_, i) => ({
      ruleId: i % 3 === 0 ? 'ci-security:proven-pin' : (i % 3 === 1 ? 'lint:mid-band-rule' : 'quality:noisy-style'),
      severity: 'error',
      file: `src/f${i}.js`,
    }));
    const out = ev.applyStandingToFindings(batch);
    assert.equal(out.counts.total, 1000);
    assert.equal(out.counts.blocking, 334);
    assert.equal(out.counts.advisory, 333);
    assert.equal(out.counts.notChecked, 333);
    assert.equal(fsReads, 1);
    assert.equal(ev.readsCount, 1);
    assert.equal(ev.stats().ledgerReads, 1);
    assert.equal(ev.stats().evaluations, 1000);
  });

  it('fails closed on missing or corrupt ledger (never promoting to blocking)', () => {
    const tmp = makeTempDir('gt-s12-corrupt-');
    const corruptPath = path.join(tmp, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not-valid-json');
    const missingEv = createStandingEvaluator({ standingLedger: path.join(tmp, 'absent.json') });
    const corruptEv = createStandingEvaluator({ standingLedger: corruptPath });
    const nullEv = createStandingEvaluator({ standingLedger: null });
    for (const ev of [missingEv, corruptEv, nullEv]) {
      assert.equal(ev.ledgerStatus, 'unavailable');
      assert.equal(ev.stats().ledgerReads, 1);
      const normal = ev.resolveRuleDecision('ci-security:proven-pin', 'error');
      const secret = ev.resolveRuleDecision('secrets:aws-key', 'error');
      assert.equal(normal.blocking, false);
      assert.equal(normal.passed, false);
      assert.equal(normal.state, 'not_checked');
      assert.match(normal.printedReason, /\[NOT CHECKED\]/);
      assert.equal(secret.blocking, false);
      assert.equal(secret.severity, 'warning');
      assert.equal(secret.state, 'advisory');
    }
  });

  it('refuses to weaken blockingBar below 0.95', () => {
    const ev = createStandingEvaluator({ standingLedger: BASE_LEDGER, blockingBar: 0.50 });
    assert.equal(ev.blockingBar, 0.95);
    assert.equal(ev.resolveRuleDecision('lint:mid-band-rule', 'error').blocking, false);
  });
});
