'use strict';

// =============================================================================
// Rule standing, ADR-021 Stage 0: a READ-ONLY label. Nothing here may change
// what blocks. The pairs below: a rule with enough clean judged findings and a
// control pair is `proven`; `error-swallow:catch-noop` today is `unproven`; and
// in both cases `blocking` is identical to what it is without the ledger.
// =============================================================================

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const { normalizeFindings } = require(path.join(ROOT, 'src', 'core', 'finding-registry.js'));
const { buildProvenance } = require(path.join(ROOT, 'src', 'core', 'report-provenance.js'));
const { BUILT_IN_MODULES } = require(path.join(ROOT, 'src', 'core', 'registry.js'));
const { generate, render } = require(path.join(ROOT, 'scripts', 'generate-rule-standing.js'));

const LEDGER = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const withLedger = (obj) => {
  const f = path.join(makeTempDir('gt-standing-'), 'ledger.json');
  fs.writeFileSync(f, JSON.stringify(obj));
  return f;
};

afterEach(() => standing._resetCache());

describe('Wilson lower bound: the one definition, pinned at the ADR-021 values', () => {
  it('0 false positives needs 73 judged findings for 0.95 and 16 for 0.80', () => {
    assert.ok(standing.wilsonLowerBound(73, 73) >= 0.95);
    assert.ok(standing.wilsonLowerBound(72, 72) < 0.95);
    assert.ok(standing.wilsonLowerBound(16, 16) >= 0.8);
    assert.ok(standing.wilsonLowerBound(15, 15) < 0.8);
  });
  it('1 false positive needs 110 for 0.95 and 25 for 0.80', () => {
    assert.ok(standing.wilsonLowerBound(109, 110) >= 0.95);
    assert.ok(standing.wilsonLowerBound(108, 109) < 0.95);
    assert.ok(standing.wilsonLowerBound(24, 25) >= 0.8);
    assert.ok(standing.wilsonLowerBound(23, 24) < 0.8);
  });
  it('no judged findings has no bound', () => assert.equal(standing.wilsonLowerBound(0, 0), null));
  it('no second copy of the constant lives anywhere else under src, scripts or website/app/lib', () => {
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.next') walk(full); }
        else if (/\.(js|cjs|mjs|ts)$/.test(e.name) && /\bwilson/i.test(fs.readFileSync(full, 'utf8'))) hits.push(path.relative(ROOT, full));
      }
    };
    for (const d of ['src', 'scripts', path.join('website', 'app', 'lib')]) walk(path.join(ROOT, d));
    const allowed = new Set([
      'src/core/rule-standing.js',
      'src/core/rule-standing-report.js',
      'src/core/judging-adjudication.js',
      'src/core/finding-labels-standing.js',
      'src/core/finding-labels-demote.js',
      'src/core/sovereign-calibration.js',
      'src/core/sovereign-policy.js',
      'scripts/calibrate-sovereign-provers.mjs',
      'scripts/calibrate-polyglot-provers.mjs',
      'scripts/cve-polyglot-replay.mjs',
      'scripts/generate-label-precision.js',
      'scripts/label-demotions-apply.js',
      'scripts/lib/judge/calibration.js',
    ]);
    assert.deepEqual(hits.filter((h) => !allowed.has(h.split(path.sep).join('/'))), []);
    for (const consumer of allowed) {
      if (consumer === 'src/core/rule-standing.js') continue;
      const src = fs.readFileSync(path.join(ROOT, consumer), 'utf8');
      assert.doesNotMatch(src, /function\s+wilsonLowerBound\b/, `${consumer} must import wilsonLowerBound, never redefine it`);
      assert.doesNotMatch(src, /\bZ\s*=\s*1\.96\b/, `${consumer} must not duplicate the Wilson Z constant`);
    }
  });
});

describe('computeStanding: the table', () => {
  it('80 real, 0 false positive, with a control pair is proven', () => {
    const s = standing.computeStanding({ rule: 'x:rule', module: 'codeQuality', tp: 80, fp: 0, controlPairs: 1 });
    assert.equal(s.standing, 'proven');
    assert.ok(s.lowerBound >= 0.95);
  });
  it('the same evidence with no control pair is not proven (a control pair is a precondition)', () => {
    assert.equal(standing.computeStanding({ rule: 'x:rule', module: 'codeQuality', tp: 80, fp: 0, controlPairs: 0 }).standing, 'unproven');
  });
  it('a few clean findings with a control pair is warning; one false positive under 20 is unproven', () => {
    assert.equal(standing.computeStanding({ rule: 'a', module: 'lint', tp: 3, fp: 0, controlPairs: 1 }).standing, 'warning');
    assert.equal(standing.computeStanding({ rule: 'a', module: 'lint', tp: 3, fp: 1, controlPairs: 1 }).standing, 'unproven');
  });
  it('20 or more findings between 0.80 and 0.95 is warning; below 0.80 is unproven', () => {
    assert.equal(standing.computeStanding({ rule: 'a', module: 'lint', tp: 24, fp: 1, controlPairs: 1 }).standing, 'warning');
    assert.equal(standing.computeStanding({ rule: 'a', module: 'lint', tp: 15, fp: 10, controlPairs: 1 }).standing, 'unproven');
  });
  it('a protected family is never below warning, and a demotion steps down one standing only', () => {
    assert.equal(standing.computeStanding({ rule: 'secrets', module: 'secrets' }).standing, 'warning');
    assert.equal(standing.computeStanding({ rule: 'a', module: 'lint', tp: 80, fp: 0, controlPairs: 1, demoted: true }).standing, 'warning');
    assert.equal(standing.computeStanding({ rule: 'a', module: 'secrets', tp: 3, fp: 0, controlPairs: 1, demoted: true }).standing, 'warning');
  });
  it('every protected-family module is a real module in the registry', () => {
    for (const modules of Object.values(standing.PROTECTED_FAMILIES)) {
      for (const m of modules) assert.ok(Object.prototype.hasOwnProperty.call(BUILT_IN_MODULES, m), `${m} is not a registered module`);
    }
  });
});

describe('the committed ledger', () => {
  it('is current: regenerating from the repo yields the same file', () => {
    assert.equal(fs.readFileSync(LEDGER, 'utf8'), render(generate()), 'run: node scripts/generate-rule-standing.js');
  });
  it('error-swallow:catch-noop (the nyilo #9019 false positive) is unproven today', () => {
    const l = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
    const row = l.rules.find((r) => r.ruleId === 'error-swallow:catch-noop');
    assert.equal(row.standing, 'unproven');
    assert.equal(row.controlPair, false);
    assert.match(row.reason, /^not yet proven/);
  });
  it('counts add up and match the rows', () => {
    const l = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
    assert.equal(l.counts.total, l.rules.length);
    assert.deepEqual(l.counts, standing.countStandings(l.rules));
  });
  it('no junk id from a quoted marker enters the ledger', () => {
    const l = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
    const fromMarkerAlone = l.rules.filter((r) => r.observed === 0 && r.n === 0 && !r.judged); // a judged row comes from a verdicts file, not a marker
    assert.ok(fromMarkerAlone.length > 0);
    for (const r of fromMarkerAlone) assert.match(r.ruleId, /^[A-Za-z][A-Za-z0-9:_.-]*$/);
  });
});

// Run the same failing finding with and without a ledger and compare what blocks.
function blockingWith(ledgerFile, module, name, file) {
  standing._useLedger(ledgerFile || path.join(makeTempDir('gt-none-'), 'absent.json'));
  const r = new TestResult(module, { blockThreshold: 0.7 });
  r.addCheck(name, false, { severity: 'error', file, message: 'boom', confidence: 0.95 });
  const findings = normalizeFindings([{ module, checks: r.checks }]);
  return { blockingChecks: r.blockingErrorChecks.length, severity: r.checks[0].severity, blocking: findings.map((f) => f.blocking), wouldBlock: findings.map((f) => f.wouldBlock), standing: findings[0].standing, checkStanding: r.checks[0].standing };
}

describe('the stamp is a label: blocking is identical with and without the ledger', () => {
  const proven = withLedger({ rules: [{ ruleId: 'quality:synthetic-proven', module: 'codeQuality', n: 80, tp: 80, fp: 0, lowerBound: 0.9542, controlPair: true, controlPairs: 1, standing: 'proven' }] });

  it('a proven rule is stamped proven and still blocks exactly as before', () => {
    const withIt = blockingWith(proven, 'codeQuality', 'quality:synthetic-proven:src/a.js:3', 'src/a.js');
    const without = blockingWith(null, 'codeQuality', 'quality:synthetic-proven:src/a.js:3', 'src/a.js');
    assert.equal(withIt.standing.state, 'proven');
    assert.equal(without.standing, null, 'no ledger: not stamped, and the fallback is stated by provenance');
    const { standing: _a, checkStanding: _b, ...restWith } = withIt;
    const { standing: _c, checkStanding: _d, ...restWithout } = without;
    assert.deepEqual(restWith, restWithout);
    assert.equal(withIt.blockingChecks, 1);
  });

  it('error-swallow:catch-noop is stamped unproven from the real ledger and still blocks exactly as before', () => {
    const withIt = blockingWith(LEDGER, 'errorSwallow', 'error-swallow:catch-noop:src/b.js:9', 'src/b.js');
    const without = blockingWith(null, 'errorSwallow', 'error-swallow:catch-noop:src/b.js:9', 'src/b.js');
    assert.equal(withIt.standing.state, 'unproven');
    assert.match(withIt.standing.reason, /^not yet proven/);
    assert.deepEqual({ ...withIt, standing: 0, checkStanding: 0 }, { ...without, standing: 0, checkStanding: 0 });
    assert.equal(withIt.blockingChecks, 1, 'Stage 0 does not stop it blocking');
    assert.deepEqual(withIt.blocking, [true]);
  });

  it('a passing check is not stamped', () => {
    const r = new TestResult('lint', { blockThreshold: 0.7 });
    r.addCheck('lint:ok', true, { severity: 'info' });
    assert.equal(r.checks[0].standing, undefined);
  });
});

describe('provenance carries one line and says so when the ledger is missing', () => {
  it('names the ledger, its digest and the counts, in shadow mode', () => {
    const line = buildProvenance({ results: [] }, {}).ruleStanding;
    assert.equal(line.status, 'ok');
    assert.equal(line.enforcement, 'shadow');
    assert.match(line.sha256, /^[0-9a-f]{64}$/);
    assert.ok(line.counts.total > 0);
  });
  it('a missing ledger reads "not checked" (never a silent pass)', () => {
    standing._useLedger(path.join(makeTempDir('gt-none-'), 'absent.json'));
    const line = buildProvenance({ results: [] }, {}).ruleStanding;
    assert.equal(line.status, 'not checked');
    assert.match(line.reason, /unavailable/);
  });
});

describe('gatetest --standing', () => {
  it('prints the counts and unproven reads "not yet proven"', () => {
    const { standingLines } = require(path.join(ROOT, 'src', 'core', 'rule-standing-report.js'));
    const text = standingLines(JSON.parse(fs.readFileSync(LEDGER, 'utf8'))).join('\n');
    assert.match(text, /\d+ proven, \d+ warning, \d+ unproven of \d+ rules/);
    assert.match(text, /unproven = not yet proven/);
    assert.ok(!/fail/i.test(text.replace(/false positives/g, '')), 'unproven is never described as failing');
  });
});
