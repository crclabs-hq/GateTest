'use strict';

// =============================================================================
// ADR-021 Stage 1: rule standing gates blocking (Doctrine 16).
// One decision (`standingDecision`), applied once in `addCheck`; every reader
// sees the resulting severity. The pairs: a rule at or above the 0.95 Wilson
// bound blocks, 0.80..0.95 is a warning, below 0.80 is not checked; a protected
// family never drops below a warning; before the grace end date an
// under-evidenced rule keeps blocking WITH its label, after it, it does not.
// The clock is injected. Every positive has its quiet control.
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
const { renderStandingLines } = require(path.join(ROOT, 'lib', 'pr-comment.js'));
const trust = require(path.join(ROOT, 'src', 'core', 'trust-context.js'));
const { DEFAULT_CONFIG } = require(path.join(ROOT, 'src', 'core', 'config.js'));

afterEach(() => standing._resetCache());

const BEFORE_GRACE_END = new Date('2026-12-01T00:00:00Z');
const AFTER_GRACE_END = new Date('2027-01-17T00:00:00Z');

function ledgerWith(rules) {
  const f = path.join(makeTempDir('gt-enforce-'), 'ledger.json');
  fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, counts: {}, rules }));
  return f;
}

/** Run one finding through addCheck + the registry and return both views. */
function scan({ rule, module = 'lint', rules, enforce = true, now = BEFORE_GRACE_END }) {
  standing._useLedger(ledgerWith(rules));
  const r = new TestResult(module, { blockThreshold: 0.7, enforceStanding: enforce, now });
  r.addCheck(rule, false, { severity: 'error', file: 'a.js', message: 'boom', confidence: 0.95 });
  const check = r.checks[0];
  const [finding] = normalizeFindings([{ module, checks: r.checks }]);
  return { check, finding, blocking: r.blockingErrorChecks.length };
}

const proven = { ruleId: 'lint:proven', tp: 100, fp: 0, controlPairs: 1 };
const middling = { ruleId: 'lint:middling', tp: 95, fp: 5, controlPairs: 1 };
const poor = { ruleId: 'lint:poor', tp: 10, fp: 30, controlPairs: 1 };

describe('the Wilson numbers the cases rest on', () => {
  it('proven >= 0.95, middling in [0.80, 0.95), poor < 0.5', () => {
    assert.ok(standing.wilsonLowerBound(100, 100) >= 0.95);
    const m = standing.wilsonLowerBound(95, 100);
    assert.ok(m >= 0.8 && m < 0.95, String(m));
    assert.ok(standing.wilsonLowerBound(10, 40) < 0.5);
  });
});

describe('enforced standing decides blocking', () => {
  it('a rule with a lower bound >= 0.95 blocks', () => {
    const { check, blocking, finding } = scan({ rule: 'lint:proven', rules: [proven] });
    assert.equal(check.standing.state, 'proven');
    assert.equal(check.severity, 'error');
    assert.equal(blocking, 1);
    assert.equal(finding.blocking, true);
  });

  it('a rule with a lower bound of ~0.9 is a warning and does not block', () => {
    const { check, blocking, finding } = scan({ rule: 'lint:middling', rules: [middling] });
    assert.equal(check.standing.state, 'warning');
    assert.equal(check.severity, 'warning');
    assert.equal(check.wouldBlock, true, 'what the old gate would have decided is preserved');
    assert.equal(blocking, 0);
    assert.equal(finding.blocking, false);
    assert.match(finding.standingEffect.label, /not blocking: unproven rule/);
  });

  it('a rule with a lower bound below 0.5 is not checked, with its reason', () => {
    const { check, blocking, finding } = scan({ rule: 'lint:poor', rules: [poor] });
    assert.equal(check.severity, 'info');
    assert.notEqual(check.notChecked, true, 'never the module-level not-checked flag, which closes the gate');
    assert.equal(blocking, 0);
    assert.equal(finding.blocking, false);
    assert.equal(finding.standingEffect.effect, 'not-checked');
    assert.match(finding.standingEffect.label, /^not checked: unproven rule \(.*precision lower bound/);
  });

  it('control: the same findings with enforcement off keep blocking (today\'s rule)', () => {
    for (const [rule, r] of [['lint:middling', middling], ['lint:poor', poor]]) {
      const out = scan({ rule, rules: [r], enforce: false });
      assert.equal(out.blocking, 1, rule);
      assert.equal(out.check.standingEffect, undefined);
    }
  });

  it('control: with no ledger nothing is stamped and nothing changes', () => {
    standing._useLedger(path.join(makeTempDir('gt-none-'), 'absent.json'));
    const r = new TestResult('lint', { blockThreshold: 0.7, enforceStanding: true });
    r.addCheck('lint:poor', false, { severity: 'error', file: 'a.js', message: 'boom', confidence: 0.95 });
    assert.equal(r.checks[0].standing, undefined);
    assert.equal(r.blockingErrorChecks.length, 1);
  });
});

describe('protected families keep their floor', () => {
  it('a secrets rule with a lower bound below 0.5 stays at least a warning (never not checked)', () => {
    const rules = [{ ruleId: 'secrets:aws-key', module: 'secrets', tp: 10, fp: 30, controlPairs: 1 }];
    const { check, finding, blocking } = scan({ rule: 'secrets:aws-key', module: 'secrets', rules });
    assert.equal(check.standing.state, 'warning');
    assert.equal(check.severity, 'warning');
    assert.equal(finding.standingEffect.effect, 'warn');
    assert.equal(blocking, 0);
  });
  it('control: an unprotected rule with the same evidence is not checked', () => {
    const rules = [{ ruleId: 'lint:aws-key', module: 'lint', tp: 10, fp: 30, controlPairs: 1 }];
    assert.equal(scan({ rule: 'lint:aws-key', rules }).check.severity, 'info');
  });
});

describe('protected floors follow what the finding is, not only the module name', () => {
  // The evidence is poor (bound < 0.5, enough findings): an unprotected rule is not checked.
  const poorRule = (ruleId, module) => ({ ruleId, module, tp: 10, fp: 30, controlPairs: 1 });
  const floored = [
    ['security:secret', 'security'],
    ['security:sql-injection', 'security'],
    ['security:weak-password-hash', 'security'],
    ['dataIntegrity:sql-injection', 'dataIntegrity'],
    ['codeQuality:path-traversal', 'codeQuality'],
    ['dependencies:typosquat', 'codeQuality'],
    // injection family, ids with no class from a module off the list
    ['misc:nosql-where', 'misc'], ['misc:xxe', 'misc'], ['misc:ldap-query', 'misc'], ['misc:xpath-concat', 'misc'],
    ['misc:shell-exec', 'misc'], ['python:exec', 'python'], ['misc:command-injection', 'misc'],
    ['misc:unsafe-deserialize', 'misc'], ['misc:ssti', 'misc'],
    // secret family
    ['misc:hardcoded-key', 'misc'], ['misc:private-key', 'misc'], ['misc:jwt-none', 'misc'], ['misc:credential-leak', 'misc'],
  ];
  for (const [rule, module] of floored) {
    it(`${rule} (module ${module}) stays at least a warning, never not checked`, () => {
      const out = scan({ rule, module, rules: [poorRule(rule, module)], now: AFTER_GRACE_END });
      assert.equal(out.check.standing.state, 'warning', rule);
      assert.equal(out.check.severity, 'warning');
      assert.equal(out.blocking, 0);
    });
  }
  it('the defect class floors a finding whose rule id says nothing (class secret, from the message)', () => {
    standing._useLedger(ledgerWith([poorRule('lint:odd-rule', 'lint')]));
    const r = new TestResult('lint', { blockThreshold: 0.7, enforceStanding: true, now: AFTER_GRACE_END });
    r.addCheck('lint:odd-rule', false, { severity: 'error', file: 'a.js', message: 'hardcoded API key found', confidence: 0.95 });
    assert.equal(r.checks[0].standing.state, 'warning');
  });
  for (const rule of ['go:sql-sprintf', 'java:sql-concat', 'rust:sql-format', 'python:sql-concat', 'security:sql-injection', 'ci-security:shell-injection', 'python:exec', 'security:secret', 'cookie-sec:js-weak-secret', 'secret-rotation:stale:private-key', 'a:sql-string-interpolation', 'a:command-exec', 'ssrf:tainted-url']) {
    it(`${rule} is floored`, () => assert.ok(standing.protectedFamilyFor({ module: 'a', rule }), rule));
  }
  for (const rule of ['sql:add-notnull-no-default', 'sql:drop-column', 'sql:drop-table', 'sql:set-notnull', 'env-vars:missing-from-example:AUTH_GITHUB_SECRET', 'a:command-palette', 'a:sql-style-guide']) {
    it(`control: ${rule} is a topic or data name, not a defect: not floored`, () => assert.equal(standing.protectedFamilyFor({ module: 'a', rule }), null, rule));
  }
  for (const [rule, module] of [['codeQuality:executor-name', 'codeQuality'], ['syntax:tokenizer', 'syntax'], ['misc:key-order', 'misc']]) {
    it(`control: ${rule} (whole tokens, not substrings) is not floored: not checked`, () => {
      const out = scan({ rule, module, rules: [poorRule(rule, module)], now: AFTER_GRACE_END });
      assert.equal(out.check.standing.state, 'unproven', rule);
      assert.equal(out.check.severity, 'info');
    });
  }
  it('control: errorSwallow:catch-noop, same evidence, goes to not checked', () => {
    const out = scan({ rule: 'errorSwallow:catch-noop', module: 'errorSwallow', rules: [poorRule('errorSwallow:catch-noop', 'errorSwallow')], now: AFTER_GRACE_END });
    assert.equal(out.check.standing.state, 'unproven');
    assert.equal(out.check.severity, 'info');
  });
});

describe('untrusted config cannot move enforcement, in either direction', () => {
  for (const value of [true, false]) {
    it(`a committed gate.enforceStanding: ${value} is withheld, named, and the default applies`, () => {
      const { config, withheld } = trust.effectiveConfig({ gate: { enforceStanding: value } }, DEFAULT_CONFIG, { untrusted: true });
      assert.notEqual(config.gate.enforceStanding, value);
      assert.equal(config.gate.enforceStanding, DEFAULT_CONFIG.gate.enforceStanding);
      assert.ok(withheld.some((w) => w.key === 'gate.enforceStanding' && w.id === 'configGate'));
    });
  }
  it('control: a trusted run keeps the committed value and withholds nothing', () => {
    const { config, withheld } = trust.effectiveConfig({ gate: { enforceStanding: false } }, DEFAULT_CONFIG, { untrusted: false });
    assert.equal(config.gate.enforceStanding, false);
    assert.deepEqual(withheld, []);
  });
});

describe('no grace (ended 2026-11-29, Craig): under-evidenced rules are advisory, never blocking', () => {
  const young = { ruleId: 'lint:young', tp: 3, fp: 0, controlPairs: 1 };

  it('before the old end date the rule is advisory and carries the unproven label, not the grace label', () => {
    const { check, blocking, finding } = scan({ rule: 'lint:young', rules: [young], now: BEFORE_GRACE_END });
    assert.equal(blocking, 0);
    assert.equal(check.severity, 'warning');
    assert.equal(finding.standingEffect.grace, undefined);
    assert.equal(finding.standingEffect.label, `unproven — advisory until measured (${String(check.standing.reason).replace(/^not yet proven: /, '')})`);
  });

  it('after the end date the same rule does not block', () => {
    const { check, blocking, finding } = scan({ rule: 'lint:young', rules: [young], now: AFTER_GRACE_END });
    assert.equal(blocking, 0);
    assert.equal(check.severity, 'warning');
    assert.equal(finding.standingEffect.grace, undefined);
  });

  it('control: a rule with enough judged findings is decided at once, grace or not', () => {
    assert.equal(scan({ rule: 'lint:poor', rules: [poor], now: BEFORE_GRACE_END }).blocking, 0);
  });

  it('control: an unproven rule with no control pair is advisory too, before and after the old end date', () => {
    const bare = { ruleId: 'lint:bare', tp: 0, fp: 0, controlPairs: 0 };
    assert.equal(scan({ rule: 'lint:bare', rules: [bare], now: BEFORE_GRACE_END }).blocking, 0);
    assert.equal(scan({ rule: 'lint:bare', rules: [bare], now: AFTER_GRACE_END }).check.severity, 'warning');
  });

  it('the grace is gone: no constants, no helpers, no typed start date', () => {
    assert.equal(standing.GRACE_START, undefined);
    assert.equal(standing.GRACE_DAYS, undefined);
    assert.equal(standing.graceEnd, undefined);
    assert.equal(standing.graceActive, undefined);
    const src = fs.readFileSync(path.join(ROOT, 'src', 'core', 'rule-standing.js'), 'utf8');
    assert.equal((src.match(/2026-11-18/g) || []).length, 0, 'the start date is typed nowhere');
  });

  it('control: a secrets rule measured at 0 real in 30 is still a warning, never not-checked', () => {
    const rules = [{ ruleId: 'secrets', module: 'secrets', tp: 0, fp: 30, controlPairs: 1 }];
    assert.equal(scan({ rule: 'secrets', module: 'secrets', rules }).check.severity, 'warning');
  });

  it('no decision carries a "blocking under grace" label, and a below-bar rule that would have blocked is not blocking', () => {
    const proven = { ruleId: 'lint:proven', tp: 73, fp: 0, controlPairs: 1 };
    assert.equal(scan({ rule: 'lint:proven', rules: [proven] }).blocking, 1);
    assert.equal(scan({ rule: 'lint:proven', rules: [proven] }).finding.standingEffect, null);
    for (const stamp of [{ state: 'unproven', n: 3, bound: 0.4, controlPair: true }, { state: 'warning', n: 5, bound: 0.5, controlPair: true }, { state: 'unproven', n: 0, bound: null, controlPair: false }]) {
      const d = standing.standingDecision(stamp, { enforce: true });
      assert.notEqual(d.effect, 'block');
      assert.doesNotMatch(String(d.label), /under grace/);
    }
  });
});

describe('enforcement switch', () => {
  it('hosted and CLI default on, raw runner off, the env and an explicit false win', () => {
    assert.equal(standing.enforcementOn({ hosted: true, env: {} }), true);
    assert.equal(standing.enforcementOn({ cli: true, env: {} }), true);
    assert.equal(standing.enforcementOn({ hosted: false, env: {} }), false);
    assert.equal(standing.enforcementOn({ explicit: true, env: {} }), true);
    assert.equal(standing.enforcementOn({ hosted: true, explicit: false, env: {} }), false);
    assert.equal(standing.enforcementOn({ cli: true, explicit: false, env: {} }), false);
    assert.equal(standing.enforcementOn({ hosted: true, env: { GATETEST_ENFORCE_STANDING: '0' } }), false);
    assert.equal(standing.enforcementOn({ cli: true, env: { GATETEST_ENFORCE_STANDING: '0' } }), false);
    assert.equal(standing.enforcementOn({ env: { GATETEST_ENFORCE_STANDING: '1' } }), true);
  });
});

describe('surfaces', () => {
  it('provenance says enforced, with no grace block; shadow otherwise', () => {
    const on = buildProvenance({ standing: { enforced: true } });
    assert.equal(on.ruleStanding.enforcement, 'enforced');
    assert.equal(on.ruleStanding.grace, undefined);
    assert.equal(buildProvenance({}).ruleStanding.enforcement, 'shadow');
  });

  it('the PR comment names advisory and not-checked counts, never a grace; says nothing when not enforced or nothing changed', () => {
    const body = renderStandingLines({ enforced: true, graceUntil: '2027-01-17', blockingUnderGrace: 2, notBlockingWarning: 1, notChecked: 1 }).join('\n');
    assert.doesNotMatch(body, /under grace/);
    assert.match(body, /reported as warnings, not blocking/);
    assert.match(body, /not checked, not blocking/);
    assert.deepEqual(renderStandingLines({ enforced: false, blockingUnderGrace: 2 }), []);
    assert.deepEqual(renderStandingLines({ enforced: true, blockingUnderGrace: 0, notBlockingWarning: 0, notChecked: 0 }), []);
    assert.deepEqual(renderStandingLines(null), []);
  });
});
