'use strict';

// =============================================================================
// Accepted-risk overrides — the move 3 audit (2026-10-15), three gaps:
//
//   1. Overriding the ONE eval() id `--format json` shows (security's) left
//      the duplicate codeQuality copy — folded out of view by the registry —
//      blocking the gate. Reproduced on a one-line `eval(input)` fixture with gluecron:allow-static-scan - comment describing the eval fixture, not code
//      `--suite standard`: BLOCKED, failedModules: [codeQuality].
//   2. finding-registry ignored `overriddenBy`, so the same run's JSON said
//      `blocking: true` for the overridden issue, and the hosted verdict
//      (website/app/lib/gate-verdict.js, which counts `f.blocking`) would
//      read FAILURE on a run the engine meant to pass.
//   3. `--until` was optional and isExpired(null) is false: every override
//      written without one was permanent.
//
// Control pairs, per gap: the override reaches the duplicate AND a
// different line / a member's own expired record stays blocking; the
// registry stops counting an overridden finding as blocking AND still
// counts a non-overridden one; a CLI override with no --until gets a printed
// 90-day expiry AND an explicit --until is kept as written.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  mergeOverrides,
  buildOverrideMatcher,
  expiryNotices,
  parseAcceptRiskArgs,
  isValidUntil,
  saveAcceptedRisks,
  DEFAULT_OVERRIDE_DAYS,
  UNTIL_SOURCES,
} = require('../src/core/accept-risk');
const { normalizeFindings, summarizeFindings, propagateOverrides, defectKey } = require('../src/core/finding-registry');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { buildJsonOutput } = require('../src/core/json-output');
const { computeGateVerdict } = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'gate-verdict.js'));

// The two ids the reproduction produced, verbatim (security owns the group,
// codeQuality's copy is folded under it).
const SECURITY_ID = 'security:security:eval():src/a.js:2';
const QUALITY_ID = 'codeQuality:quality:eval() usage detected:src/a.js:2';

const chk = (name, over = {}) => ({ name, passed: false, severity: 'error', confidence: 1, message: name, ...over });

// ---------------------------------------------------------------------------
// Gap 2 — the registry honours an active override.
// ---------------------------------------------------------------------------

describe('finding-registry — an overridden finding is not blocking', () => {
  it('blocking is false and overriddenBy names the record; a sibling without one still blocks', () => {
    const override = { id: 'security:eval-a', reason: 'sandboxed' };
    const f = normalizeFindings([{ module: 'security', checks: [
      chk('eval-a', { file: 'a.js', line: 1, message: 'eval() detected', overriddenBy: override }),
      chk('eval-b', { file: 'b.js', line: 1, message: 'eval() detected' }),
    ] }]);
    const a = f.find((x) => x.id === 'security:eval-a');
    const b = f.find((x) => x.id === 'security:eval-b');
    assert.equal(a.blocking, false, 'the overridden finding must not read as blocking');
    assert.equal(a.overriddenBy, 'security:eval-a');
    assert.equal(b.blocking, true, 'control: the finding with no override still blocks');
    assert.equal(b.overriddenBy, null);
  });

  it('summary counts it as overridden — never as blocking, never as a low-confidence soft error', () => {
    const s = summarizeFindings(normalizeFindings([{ module: 'security', checks: [
      chk('eval-a', { file: 'a.js', line: 1, message: 'eval() detected', overriddenBy: { id: 'security:eval-a' } }),
    ] }]));
    assert.equal(s.blocking, 0);
    assert.equal(s.softErrors, 0);
    assert.equal(s.hiddenLowConfidence, 0);
    assert.equal(s.overridden, 1);
  });
});

// ---------------------------------------------------------------------------
// Gap 1 — one identity: the override covers the duplicate group.
// ---------------------------------------------------------------------------

function evalPair(securityOver = {}, qualityOver = {}) {
  return [
    { module: 'security', checks: [chk('security:eval():src/a.js:2', { file: 'src/a.js', line: 2, message: 'CRITICAL: eval() detected', ...securityOver })] },
    { module: 'codeQuality', checks: [chk('quality:eval() usage detected:src/a.js:2', { file: 'src/a.js', line: 2, message: 'eval() usage detected at line 2', ...qualityOver })] },
  ];
}

describe('finding-registry — propagateOverrides', () => {
  it('defectKey is the identity markDuplicates folds on (file:line:class), null when any part is missing', () => {
    assert.equal(defectKey({ file: 'src/a.js', line: 2, class: 'eval' }), 'src/a.js:2:eval');
    assert.equal(defectKey({ file: 'src/a.js', line: null, class: 'eval' }), null);
    assert.equal(defectKey({ file: 'src/a.js', line: 2, class: null }), null);
  });

  it('an override on the visible (primary) id covers the folded duplicate', () => {
    const override = { id: SECURITY_ID, reason: 'sandboxed input' };
    const results = evalPair({ overriddenBy: override });
    const out = propagateOverrides(results);
    assert.deepEqual(out.modules, ['codeQuality']);
    assert.equal(results[1].checks[0].overriddenBy, override);
    assert.equal(results[1].checks[0].overrideVia, SECURITY_ID);
  });

  it('an override on the folded (hidden) id covers the primary too — the defect, not the module', () => {
    const results = evalPair({}, { overriddenBy: { id: QUALITY_ID, reason: 'r' } });
    propagateOverrides(results);
    assert.equal(results[0].checks[0].overriddenBy.id, QUALITY_ID);
  });

  it('control: a different line is a different defect and is not covered', () => {
    const results = evalPair({ overriddenBy: { id: SECURITY_ID, reason: 'r' } }, { line: 3, name: 'quality:eval:src/a.js:3' });
    assert.deepEqual(propagateOverrides(results).modules, []);
    assert.equal(results[1].checks[0].overriddenBy, undefined);
  });

  it('control: a member\'s OWN expired override wins — it keeps blocking', () => {
    const expired = { id: QUALITY_ID, reason: 'old', until: '2020-01-01' };
    const results = evalPair({ overriddenBy: { id: SECURITY_ID, reason: 'r' } }, { expiredOverride: expired });
    propagateOverrides(results);
    assert.equal(results[1].checks[0].overriddenBy, undefined);
    assert.equal(results[1].checks[0].expiredOverride, expired);
  });

  it('control: a suppressed duplicate is left alone (already out of every count)', () => {
    const results = evalPair({ overriddenBy: { id: SECURITY_ID, reason: 'r' } }, { suppressed: true });
    assert.deepEqual(propagateOverrides(results).modules, []);
  });
});

// ---------------------------------------------------------------------------
// Gap 1 + 2 end to end — the real runner, two modules reporting one eval().
// ---------------------------------------------------------------------------

describe('runner — one override, one defect, every surface agrees', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-accept-dup-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function registerEvalModules(runner, opts = {}) {
    runner.register('security', {
      async run(result) {
        // Finish LAST under --parallel: the duplicate is reported before the
        // module whose id the override names has reported anything.
        await new Promise((r) => setTimeout(r, 20));
        result.addCheck('security:eval():src/a.js:2', false, { severity: 'error', file: 'src/a.js', line: 2, message: 'CRITICAL: eval() detected', confidence: 0.95 });
      },
    });
    runner.register('codeQuality', {
      async run(result) {
        result.addCheck(`quality:eval() usage detected:src/a.js:${opts.qualityLine || 2}`, false, { severity: 'error', file: 'src/a.js', line: opts.qualityLine || 2, message: `eval() usage detected at line ${opts.qualityLine || 2}`, confidence: 0.95 });
      },
    });
  }

  async function scan(overrides, opts = {}) {
    const runner = new GateTestRunner(new GateTestConfig(tmp), {
      acceptRiskOverrides: mergeOverrides([], overrides),
      parallel: opts.parallel === true,
    });
    registerEvalModules(runner, opts);
    return runner.run(['security', 'codeQuality']);
  }

  for (const parallel of [false, true]) {
    it(`overriding the visible id PASSES the gate (${parallel ? 'parallel' : 'sequential'})`, async () => {
      const summary = await scan([{ id: SECURITY_ID, reason: 'sandboxed input', until: '2099-01-01' }], { parallel });
      assert.equal(summary.gateStatus, 'PASSED', JSON.stringify(summary.failedModules));
      assert.equal(summary.modules.failed, 0);
      assert.equal(summary.checks.blockingErrors, 0);
      assert.equal(summary.findings.filter((f) => f.blocking).length, 0, 'registry must agree with the gate');
      assert.equal(summary.overrides.length, 1);
      assert.equal(summary.overrides[0].findings, 2, 'one record, both modules\' reports of the defect');
      assert.deepEqual([...summary.overrides[0].modules].sort(), ['codeQuality', 'security']);
    });
  }

  it('--format json says blocking: 0 and names the record on the issue', async () => {
    const summary = await scan([{ id: SECURITY_ID, reason: 'sandboxed input', until: '2099-01-01' }]);
    const doc = buildJsonOutput(summary, { projectRoot: tmp, suite: 'standard', exitCode: 0 });
    assert.equal(doc.gateStatus, 'PASSED');
    assert.equal(doc.counts.blocking, 0);
    assert.equal(doc.counts.overridden, 1);
    assert.equal(doc.issues.length, 1, 'the duplicate stays folded');
    assert.equal(doc.issues[0].blocking, false);
    assert.equal(doc.issues[0].overriddenBy, SECURITY_ID);
  });

  it('the hosted verdict reads the same run as success in strict mode, with nothing "held back"', async () => {
    const summary = await scan([{ id: SECURITY_ID, reason: 'sandboxed input', until: '2099-01-01' }]);
    const v = computeGateVerdict({
      status: 'complete',
      findings: summary.findings,
      findingSummary: summary.findingSummary,
      engineMeta: { gateStatus: summary.gateStatus },
    }, 'strict');
    assert.equal(v.state, 'success', v.reason);
    assert.equal(v.blocking, 0);
    assert.equal(v.softErrors, 0, 'an accepted risk is not a low-confidence error');
  });

  it('control: no override → BLOCKED, the registry says blocking', async () => {
    const summary = await scan([]);
    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.equal(summary.findings.filter((f) => f.blocking && !f.duplicateOf).length, 1);
  });

  it('control: the duplicate on a DIFFERENT line still blocks', async () => {
    const summary = await scan([{ id: SECURITY_ID, reason: 'r', until: '2099-01-01' }], { qualityLine: 7 });
    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.deepEqual(summary.failedModules.map((m) => m.module), ['codeQuality']);
  });

  it('control: an EXPIRED override on the visible id leaves the whole defect blocking', async () => {
    const summary = await scan([{ id: SECURITY_ID, reason: 'r', until: '2020-01-01' }]);
    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.equal(summary.overrides[0].expired, true);
  });

  it('a crashed module is never re-settled to passed (the --fix re-evaluation used to do this)', async () => {
    const runner = new GateTestRunner(new GateTestConfig(tmp), { autoFix: true });
    runner.register('crashing', { async run() { throw new Error('Module exploded'); } });
    const summary = await runner.run(['crashing']);
    assert.equal(summary.modules.failed, 1);
    assert.equal(summary.gateStatus, 'BLOCKED');
  });
});

// ---------------------------------------------------------------------------
// Gap 3 — nothing is accepted forever.
// ---------------------------------------------------------------------------

describe('accept-risk — expiry is never silently permanent', () => {
  const NOW = new Date('2026-10-15T12:00:00Z');

  it('a CLI override with no --until expires in 90 days, and says so', () => {
    const [o] = mergeOverrides([], [{ id: 'a:1', reason: 'r', until: null, by: null }], { now: NOW });
    assert.equal(DEFAULT_OVERRIDE_DAYS, 90);
    assert.equal(o.until, '2027-01-13');
    assert.equal(o.untilSource, 'default');
    assert.equal(buildOverrideMatcher([o], { now: new Date('2027-01-14T00:00:00Z') }).match('a:1').expired, true,
      'the defaulted expiry is a real one');
    assert.match(expiryNotices([o])[0], /a:1: no --until given — expires 2027-01-13 \(90-day default\)/);
  });

  it('control: an explicit --until is kept as written and prints nothing', () => {
    const [o] = mergeOverrides([], [{ id: 'a:1', reason: 'r', until: '2026-12-31' }], { now: NOW });
    assert.equal(o.until, '2026-12-31');
    assert.equal(o.untilSource, 'explicit');
    assert.deepEqual(expiryNotices([o]), []);
  });

  it('a legacy file entry with no until expires 90 days after it was recorded, warned', () => {
    const [o] = mergeOverrides([{ id: 'f:1', reason: 'r', created: '2026-09-25T08:00:00.000Z' }], [], { now: NOW });
    assert.equal(o.until, '2026-12-24');
    assert.equal(o.untilSource, 'legacy-default');
    assert.match(expiryNotices([o])[0], /f:1 in \.gatetest\/accepted-risks\.json has no valid "until" — treated as expiring 2026-12-24/);
  });

  it('a legacy entry with neither until nor created is warned as never-expiring, and its age is not reset to this run', () => {
    const [o] = mergeOverrides([{ id: 'f:2', reason: 'r' }], [], { now: NOW });
    assert.equal(o.until, null);
    assert.equal(o.untilSource, 'undated');
    assert.equal(o.created, null, 'stamping created=now would restart its 90 days on every run');
    assert.match(expiryNotices([o])[0], /will not expire until you add an "until"/);
  });

  it('a file until that is not a date is named in the warning, never read as "never expires"', () => {
    const [o] = mergeOverrides([{ id: 'f:3', reason: 'r', until: 'soon', created: '2026-10-01T00:00:00Z' }], [], { now: NOW });
    assert.equal(o.untilSource, 'legacy-default');
    assert.equal(o.until, '2026-12-30');
    assert.match(expiryNotices([o])[0], /\("until": "soon" is not a date\)/);
  });

  it('--until that is not a calendar date is a parse error and the group is not applied', () => {
    const r = parseAcceptRiskArgs(['--accept-risk', 'a:1', '--reason', 'r', '--until', '2026-02-31']);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /--until "2026-02-31" is not a date/);
    assert.deepEqual(mergeOverrides([], r.overrides), []);
    for (const bad of ['tomorrow', '2026-13-01', '31/12/2026', '']) assert.equal(isValidUntil(bad), false, bad);
    for (const good of ['2026-12-31', '2026-12-31T00:00:00.000Z']) assert.equal(isValidUntil(good), true, good);
  });

  it('every untilSource the merge produces is a declared one', () => {
    const merged = mergeOverrides(
      [{ id: 'a', reason: 'r' }, { id: 'b', reason: 'r', created: '2026-10-01T00:00:00Z' }, { id: 'c', reason: 'r', until: '2026-12-01' }],
      [{ id: 'd', reason: 'r' }],
      { now: NOW },
    );
    for (const o of merged) assert.ok(UNTIL_SOURCES.includes(o.untilSource), o.untilSource);
  });

  it('--persist writes the printed expiry, never the per-run bookkeeping', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-accept-save-'));
    try {
      const merged = mergeOverrides([], [{ id: 'a:1', reason: 'r' }], { now: NOW });
      const file = saveAcceptedRisks(dir, merged);
      const [written] = JSON.parse(fs.readFileSync(file, 'utf-8'));
      assert.equal(written.until, '2027-01-13');
      assert.equal('untilSource' in written, false);
      assert.equal(mergeOverrides([written], [], { now: NOW })[0].untilSource, 'explicit', 'next run reads it as explicit');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// =============================================================================
// One definition of "real calendar date", the same answer in every timezone
// (review on head 885254cd). accept-risk.js had its own copy that accepted
// '2026-10-16T20:00' with no zone: that parses as LOCAL time, so the same
// committed accepted-risks.json entry was valid under TZ=UTC and invalid on
// a machine east of it. Control pair: a zone-less time is rejected in every
// zone AND a time with Z or an offset is accepted in every zone.
// =============================================================================
describe('accept-risk — until is the one isValidIsoDate definition, timezone-independent', () => {
  const NOW = new Date('2026-10-15T12:00:00Z');
  const { spawnSync } = require('child_process');
  const CASES = {
    '2026-10-16': true,
    '2026-10-16T20:00:00Z': true,
    '2026-10-16T20:00:00.000Z': true,
    '2026-10-16T20:00Z': true,
    '2026-10-16T20:00:00+13:00': true,
    '2026-10-16T20:00:00-05:00': true,
    '2026-10-16T20:00': false,          // no zone: local time — machine-dependent
    '2026-10-16T20:00:00': false,       // same
    '2026-10-16T20:00:00.000': false,   // same
    '2026-02-30T00:00:00Z': false,      // not a calendar date
    '2026-10-16T25:00:00Z': false,      // no hour 25
    '2026-10-16T20:60:00Z': false,      // no minute 60
    '2026-10-16T20:00:00+24:00': false, // no such offset
  };

  it('gives the same answer under UTC, UTC+13 and UTC-7', () => {
    const modPath = path.join(__dirname, '..', 'src', 'core', 'accept-risk.js');
    const script = `const { isValidUntil } = require(${JSON.stringify(modPath)});
      const cases = ${JSON.stringify(Object.keys(CASES))};
      process.stdout.write(JSON.stringify(Object.fromEntries(cases.map((c) => [c, isValidUntil(c)]))));`;
    for (const tz of ['UTC', 'Pacific/Auckland', 'America/Los_Angeles']) {
      const r = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: tz }, encoding: 'utf-8' });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), CASES, `TZ=${tz}`);
    }
  });

  it('is the onboarding-mode definition, imported — no second date pattern in accept-risk.js', () => {
    const { isValidIsoDate } = require('../src/core/onboarding-mode');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'accept-risk.js'), 'utf-8');
    assert.match(src, /require\('\.\/onboarding-mode'\)/);
    assert.doesNotMatch(src, /\d\{4\}-\d\{2\}-\d\{2\}/, 'accept-risk.js defines its own date pattern');
    for (const [c, want] of Object.entries(CASES)) assert.equal(isValidIsoDate(c, { allowTime: true }), want, c);
  });

  it('a file entry with a zone-less time is named as not a date and falls back — never machine-dependent', () => {
    const [o] = mergeOverrides([{ id: 'f:tz', reason: 'r', until: '2026-12-01T20:00', created: '2026-10-01T00:00:00Z' }], [], { now: NOW });
    assert.equal(o.untilSource, 'legacy-default');
    assert.match(expiryNotices([o])[0], /\("until": "2026-12-01T20:00" is not a date\)/);
    const [ok] = mergeOverrides([{ id: 'f:z', reason: 'r', until: '2026-12-01T20:00:00Z' }], [], { now: NOW });
    assert.equal(ok.untilSource, 'explicit');
    assert.equal(ok.until, '2026-12-01T20:00:00Z');
  });
});
