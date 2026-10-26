'use strict';

// =============================================================================
// The duplicate fold (decided 2026-10-25, precision program): several modules
// reporting the SAME defect on one line count ONCE in the gate's blocking
// count — the count the corpus ceilings and the NodeGoat floor judge. Every
// module's finding stays in the report, stamped `foldedInto`.
//
// One definition (src/core/confidence.js sameDefectKey / foldBlockingChecks)
// used by the runner's summary, the finding registry's ranked view and the
// real-world corpus (findingsFromReport). Each positive below has a control:
// two genuinely different defects on one line must NOT fold, and anything
// unknown (no line, an unlisted rule, an aggregate, a model verdict) must
// stay counted — the fold fails closed.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { sameDefectKey, foldBlockingChecks, SAME_DEFECT_FAMILIES, isBlockingCheck } = require('../src/core/confidence');
const { findingsFromReport } = require('../src/core/confidence-calibration');
const { ruleIdentity } = require('../src/core/rule-identity');
const { normalizeFindings, summarizeFindings } = require('../src/core/finding-registry');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { splitFindings, judgeRepo } = require('../scripts/real-world-precision');

const F = 'app/routes/contributions.js';

// The exact shapes measured on NodeGoat c5cb68a7 (reports of 2026-10-25).
const evalSecurity = (line = 32, file = F) => ({ module: 'security', check: { name: `security:eval():${file}:${line}`, passed: false, severity: 'error', file, line, column: 23, message: 'CRITICAL: eval() detected', confidence: 1 } });
const evalQuality = (line = 32, file = F) => ({ module: 'codeQuality', check: { name: `quality:eval() usage detected:${file}:${line}`, passed: false, severity: 'error', file, line, message: `eval() usage detected at line ${line}`, confidence: 1 } });
const evalTaint = (line = 32, file = F) => ({ module: 'crossFileTaint', check: { name: `taint:sink:eval:${file}:${line}`, passed: false, severity: 'error', file, line, sink: 'eval', message: 'Taint: `preTax` (from request input) reaches `eval` sink without sanitisation', confidence: 1 } });
const secretSecurity = (line, file, type = 'API Key') => ({ module: 'security', check: { name: `security:secret:${file}:${line}`, passed: false, severity: 'error', file, line, patternType: type, message: `Potential ${type} found in ${file}:${line}`, confidence: 1 } });
const secretsModule = (line, file, details) => ({ module: 'secrets', check: { name: `secrets:${file}`, passed: false, severity: 'error', file, line, message: `${details.length} potential secret(s) found`, details, confidence: 1 } });
const withIds = (entries) => entries.map((e) => ({ id: `${e.module}:${e.check.name}`, ...e }));

describe('sameDefectKey / foldBlockingChecks — what folds', () => {
  it('one eval() reported by security, codeQuality and crossFileTaint is ONE defect (NodeGoat contributions.js:32)', () => {
    const r = foldBlockingChecks(withIds([evalSecurity(), evalQuality(), evalTaint()]));
    assert.equal(r.count, 2);
    assert.equal(r.folds.length, 1);
    assert.equal(r.folds[0].family, 'eval-call');
    assert.equal(r.folds[0].primary.module, 'crossFileTaint', 'the taint path is the primary: the most actionable report');
    assert.deepEqual(r.folds[0].folded.map((d) => d.module), ['security', 'codeQuality']);
    assert.deepEqual(r.primaryOf, [2, 2, -1]);
  });

  it('one innerHTML assignment by security and codeQuality is one defect (rails guides.js:297)', () => {
    const file = 'guides/assets/javascripts/guides.js';
    const r = foldBlockingChecks(withIds([
      { module: 'codeQuality', check: { name: `quality:innerHTML assignment detected — use textContent or sanitize:${file}:297`, file, line: 297, severity: 'error' } },
      { module: 'security', check: { name: `security:innerHTML assignment:${file}:297`, file, line: 297, severity: 'error' } },
    ]));
    assert.equal(r.count, 1);
    assert.equal(r.folds[0].primary.module, 'security');
  });

  it('one committed API key by security:secret and the secrets module (same line, same type, one instance) is one defect', () => {
    const file = 'config/env/development.js';
    const r = foldBlockingChecks(withIds([
      secretsModule(6, file, [{ type: 'API Key', line: 6 }]),
      secretSecurity(6, file, 'API Key'),
    ]));
    assert.equal(r.count, 1);
    assert.equal(r.folds[0].family, 'committed-secret-literal');
    assert.equal(r.folds[0].primary.module, 'security');
  });

  it('every family member is a (module, rule) pair, and no rule is in two families', () => {
    const seen = new Set();
    for (const fam of SAME_DEFECT_FAMILIES) {
      assert.ok(fam.members.length >= 2, `${fam.family}: a family of one folds nothing`);
      for (const m of fam.members) {
        const k = `${m.module}|${m.rule}`;
        assert.ok(!seen.has(k), `${k} is in two families`);
        seen.add(k);
      }
    }
  });
});

describe('sameDefectKey / foldBlockingChecks — what must NOT fold (fails closed)', () => {
  it('a hardcoded secret and an eval() on the SAME line are two defects', () => {
    const file = 'src/eval.js'; // the file name even matches the registry's eval class
    const r = foldBlockingChecks(withIds([
      secretSecurity(3, file),
      evalQuality(3, file),
      secretsModule(3, file, [{ type: 'API Key', line: 3 }]),
      evalTaint(3, file),
    ]));
    // the two secret reports fold together, the two eval reports fold
    // together — but a secret never folds into an eval, or back
    assert.equal(r.count, 2);
    assert.deepEqual(r.folds.map((f) => f.family).sort(), ['committed-secret-literal', 'eval-call']);
    for (const f of r.folds) {
      const fams = new Set([f.primary, ...f.folded].map((x) => (/secret/.test(x.rule) ? 'secret' : 'eval')));
      assert.equal(fams.size, 1, `fold ${JSON.stringify(f)} mixes a secret and an eval`);
    }
  });

  it('control: a secret and an eval alone on one line — nothing folds, both count', () => {
    const r = foldBlockingChecks(withIds([secretSecurity(3, 'src/a.js'), evalQuality(3, 'src/a.js')]));
    assert.equal(r.count, 0);
    assert.deepEqual(r.folds, []);
  });

  it('a private key and an API key on one line are two secrets (the kind must agree)', () => {
    const file = 'config/keys.js';
    const r = foldBlockingChecks(withIds([
      secretsModule(4, file, [{ type: 'Private Key', line: 4 }]),
      secretSecurity(4, file, 'API Key'),
    ]));
    assert.equal(r.count, 0);
  });

  it('a secrets check holding TWO instances is two defects and never folds', () => {
    const file = 'config/env/all.js';
    const r = foldBlockingChecks(withIds([
      secretsModule(8, file, [{ type: 'API Key', line: 8 }, { type: 'API Key', line: 9 }]),
      secretSecurity(8, file),
    ]));
    assert.equal(r.count, 0);
  });

  it('a secrets check whose one instance sits on another line does not fold', () => {
    const file = 'config/env/all.js';
    const r = foldBlockingChecks(withIds([secretsModule(8, file, [{ type: 'API Key', line: 9 }]), secretSecurity(8, file)]));
    assert.equal(r.count, 0);
  });

  it('a stale-key ROTATION finding is not the committed literal: deleting the literal does not rotate a key in history', () => {
    const file = 'artifacts/cert/server.key';
    const r = foldBlockingChecks(withIds([
      secretsModule(1, file, [{ type: 'Private Key', line: 1 }]),
      { module: 'secretRotation', check: { name: `secret-rotation:stale:private-key:${file}:1`, file, line: 1, kind: 'private-key', severity: 'error' } },
    ]));
    assert.equal(r.count, 0);
  });

  it('different lines never fold', () => {
    assert.equal(foldBlockingChecks(withIds([evalSecurity(32), evalQuality(33)])).count, 0);
  });

  it('different files never fold', () => {
    assert.equal(foldBlockingChecks(withIds([evalSecurity(32, 'a.js'), evalQuality(32, 'b.js')])).count, 0);
  });

  it('a check without a line, or with a non-integer line, never folds', () => {
    const a = evalSecurity(); delete a.check.line;
    const b = evalQuality(); b.check.line = '32';
    assert.equal(sameDefectKey(a.module, a.check), null);
    assert.equal(sameDefectKey(b.module, b.check), null);
    assert.equal(foldBlockingChecks(withIds([a, evalQuality(), evalTaint()])).count, 1, 'only the two with a line fold');
    assert.equal(foldBlockingChecks(withIds([b, evalSecurity()])).count, 0);
  });

  it('a check without a file never folds', () => {
    const a = evalSecurity(); delete a.check.file;
    assert.equal(sameDefectKey(a.module, a.check), null);
  });

  it('an unlisted rule pair on one line never folds (SSRF and an open redirect, NodeGoat-shaped)', () => {
    const r = foldBlockingChecks(withIds([
      { module: 'ssrf', check: { name: 'ssrf:tainted-url:app/r.js:16', file: 'app/r.js', line: 16 } },
      { module: 'security', check: { name: 'security:open redirect risk:app/r.js:16', file: 'app/r.js', line: 16 } },
    ]));
    assert.equal(r.count, 0);
  });

  it('a listed rule reported under the WRONG module never folds', () => {
    const fake = { module: 'lint', check: evalQuality().check };
    assert.equal(sameDefectKey(fake.module, fake.check), null);
    assert.equal(foldBlockingChecks(withIds([fake, evalSecurity()])).count, 0);
  });

  it('the same module reporting a line twice is not a cross-module fold', () => {
    const a = evalSecurity();
    const b = evalSecurity();
    assert.equal(foldBlockingChecks([{ id: 'x', ...a }, { id: 'y', ...b }]).count, 0);
    // with a second module present, exactly one of security's two stays counted besides the primary
    const r = foldBlockingChecks([{ id: 'x', ...a }, { id: 'y', ...b }, { id: 'z', ...evalTaint() }]);
    assert.equal(r.count, 1);
  });

  it('a model-judged finding never folds', () => {
    const a = evalSecurity(); a.check.verdictSource = 'model';
    assert.equal(sameDefectKey(a.module, a.check), null);
    assert.equal(foldBlockingChecks(withIds([a, evalQuality()])).count, 0);
  });

  it('garbage in → nothing folds, nothing throws', () => {
    assert.deepEqual(foldBlockingChecks(null), { count: 0, primaryOf: [], folds: [] });
    assert.equal(foldBlockingChecks([null, {}, { module: 'security' }]).count, 0);
    assert.equal(sameDefectKey(null, {}), null);
  });
});

describe('the finding registry folds a BLOCKING finding only by the gate\'s definition', () => {
  const chk = (name, over) => ({ name, passed: false, severity: 'error', confidence: 1, ...over });

  it('a secret and an eval() on one line of eval.js stay two blocking entries (the class regex alone folded them)', () => {
    const f = normalizeFindings([
      { module: 'security', checks: [chk('security:secret:src/eval.js:3', { file: 'src/eval.js', line: 3, patternType: 'API Key', message: 'Potential API Key found in src/eval.js:3' })] },
      { module: 'codeQuality', checks: [chk('quality:eval() usage detected:src/eval.js:3', { file: 'src/eval.js', line: 3, message: 'eval() usage detected at line 3' })] },
    ]);
    assert.equal(f.filter((x) => x.blocking && !x.duplicateOf).length, 2);
    assert.equal(summarizeFindings(f).blocking, 2);
  });

  it('control: the same eval() by three modules is one blocking entry with two duplicates under the gate primary', () => {
    const f = normalizeFindings([
      { module: 'security', checks: [evalSecurity().check] },
      { module: 'codeQuality', checks: [evalQuality().check] },
      { module: 'crossFileTaint', checks: [evalTaint().check] },
    ]);
    const primary = f.find((x) => !x.duplicateOf);
    assert.equal(primary.module, 'crossFileTaint');
    assert.equal(f.filter((x) => x.duplicateOf === primary.id).length, 2);
    assert.equal(summarizeFindings(f).blocking, 1);
  });

  it('a NON-blocking report of the line is still folded by class for presentation (no count changes)', () => {
    const soft = evalQuality().check; soft.confidence = 0.4;
    const f = normalizeFindings([{ module: 'security', checks: [evalSecurity().check] }, { module: 'codeQuality', checks: [soft] }]);
    const q = f.find((x) => x.module === 'codeQuality');
    assert.equal(q.blocking, false);
    assert.equal(q.duplicateOf, `security:${evalSecurity().check.name}`);
  });
});

describe('runner — the gate counts each defect once, and the report keeps every finding', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-fold-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(extraSecretLine) {
    const runner = new GateTestRunner(new GateTestConfig(tmp), {});
    const add = (entry) => (result) => {
      const { name, passed, ...details } = entry.check; // eslint-disable-line no-unused-vars
      result.addCheck(name, false, details);
    };
    const reg = (name, entries) => runner.register(name, { async run(result) { for (const e of entries) add(e)(result); } });
    reg('security', [evalSecurity(), ...(extraSecretLine ? [secretSecurity(32, F)] : [])]);
    reg('codeQuality', [evalQuality()]);
    reg('crossFileTaint', [evalTaint()]);
    reg('secrets', extraSecretLine ? [secretsModule(32, F, [{ type: 'API Key', line: 32 }])] : []);
    return runner.run(['security', 'codeQuality', 'crossFileTaint', 'secrets']);
  }

  it('three reports of one eval() → blockingErrors 1, before the fold 3, folded 2, every report still in results', async () => {
    const s = await scan(false);
    assert.equal(s.gateStatus, 'BLOCKED', 'a fold never opens the gate');
    assert.equal(s.checks.blockingErrors, 1);
    assert.equal(s.checks.blockingErrorsBeforeFold, 3);
    assert.equal(s.checks.blockingFolded, 2);
    assert.equal(s.checks.blockingErrorsDeterministic, 1);
    assert.equal(s.blockingFolds.length, 1);
    const all = s.results.flatMap((r) => r.checks.map((c) => ({ module: r.module, c })));
    assert.equal(all.length, 3, 'nothing is removed from the report');
    const folded = all.filter((x) => x.c.foldedInto);
    assert.equal(folded.length, 2);
    for (const x of folded) assert.equal(x.c.foldedInto, `crossFileTaint:${evalTaint().check.name}`);
    // the registry's ranked view agrees with the gate
    assert.equal(s.findingSummary.blocking, s.checks.blockingErrors);
  });

  it('a secret on the SAME line as that eval() stays its own defect: 2 blocking (eval + secret), 3 folded', async () => {
    const s = await scan(true);
    assert.equal(s.checks.blockingErrorsBeforeFold, 5);
    assert.equal(s.checks.blockingErrors, 2);
    assert.equal(s.checks.blockingFolded, 3);
    assert.deepEqual(s.blockingFolds.map((f) => f.family).sort(), ['committed-secret-literal', 'eval-call']);
    assert.equal(s.findingSummary.blocking, 2);
  });

  it('the corpus reading the same report agrees with the summary line (no mismatch, so live/environment stay split)', async () => {
    const s = await scan(true);
    const findings = findingsFromReport({ results: s.results }, ruleIdentity);
    assert.equal(findings.filter((f) => f.blocking).length, 5, 'every blocking report is still a finding');
    assert.equal(findings.filter((f) => f.foldedInto).length, 3);
    const split = splitFindings(s.checks.blockingErrors, findings);
    assert.equal(split.mismatch, undefined, 'the report and the summary line must agree after the fold');
    assert.equal(split.ruleBlocking, 2);
    assert.equal(split.live, 0);
  });

  it('control: the unfolded count against the folded report is a mismatch — the corpus fails closed, never greener', () => {
    const findings = findingsFromReport({ results: [
      { module: 'security', checks: [evalSecurity().check] },
      { module: 'codeQuality', checks: [evalQuality().check] },
    ] }, ruleIdentity);
    const split = splitFindings(2, findings);
    assert.equal(split.mismatch, 1);
    assert.equal(split.live, null);
    // and a floor is not judged on it
    const v = judgeRepo({ name: 'NodeGoat', minBlocking: 1 }, { blocking: 2, findings });
    assert.equal(v.unjudged, true);
  });

  it('isBlockingCheck is still the gate predicate: a suppressed or overridden duplicate is never in the fold', () => {
    const a = evalSecurity(); a.check.suppressed = true;
    assert.equal(isBlockingCheck(a.check), false);
    const findings = findingsFromReport({ results: [
      { module: 'security', checks: [a.check] },
      { module: 'codeQuality', checks: [evalQuality().check] },
    ] }, ruleIdentity);
    assert.equal(findings.filter((f) => f.foldedInto).length, 0);
  });
});
