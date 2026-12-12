'use strict';
// Control-pair tests for ADR-025 Stage 3 demote-only standing applier & protected-family human-review queue guard (GT-F.223).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const [fs, os, path, { spawnSync }] = ['node:fs', 'node:os', 'node:path', 'node:child_process'].map(require);
const ROOT = path.resolve(__dirname, '..');
const { planLabelDemotions, verifyDemoteOnlyInvariant, wilsonUpperBound, renderStandingLedger } = require(path.join(ROOT, 'src', 'core', 'finding-labels-demote'));
const { evaluateStandingRatchet } = require(path.join(ROOT, 'src', 'core', 'standing-ratchet-guard'));
const { buildShadowPrecisionReport } = require(path.join(ROOT, 'scripts', 'generate-label-precision'));
const [CLI, REAL_STANDING] = [path.join(ROOT, 'scripts', 'label-demotions-apply.js'), path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json')];
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000 });
const makeStandingLedger = (rules) => {
  const counts = { proven: 0, warning: 0, unproven: 0, total: rules.length };
  for (const r of rules) counts[r.standing] += 1;
  return { schemaVersion: 1, note: 'fixture', thresholds: { z: 1.96, minJudged: 20, provenBound: 0.95, warningBound: 0.8 }, protectedFamilies: { secrets: ['secrets', 'secretRotation'], 'supply-chain': ['dependencies', 'sbom'], injection: ['crossFileTaint', 'liveSqlInjection', 'liveXss', 'livePathTraversal', 'promptSafety'] }, counts, rules };
};
const makeRule = (ruleId, o = {}) => ({ ruleId, module: 'quality', n: 80, tp: 80, fp: 0, lowerBound: 0.9542, controlPair: true, standing: 'proven', reason: 'proven: 80 judged findings, 0 false positives, precision lower bound 0.9542', controlPairs: 1, demoted: false, observed: 5, ...o });

describe('Control 1: strictly demote-only behavior & threshold gating', () => {
  it('demotes noisy proven non-protected rule, preserves clean proven rules, and holds below org floor', () => {
    const ledger = makeStandingLedger([
      makeRule('a11y:html-lang', { module: 'accessibility' }), makeRule('a11y:img-alt', { module: 'accessibility' }),
      makeRule('lint:low-org-noisy'), makeRule('lint:noisy-style'),
    ]);
    const plan = planLabelDemotions(ledger, { status: 'ok', thresholds: { minSample: 10, minDistinctOrgs: 5, wilsonBar: 0.95 }, rules: [{ ruleId: 'lint:noisy-style', tp: 4, fp: 16, unsure: 0, distinctOrgs: 6 }, { ruleId: 'a11y:html-lang', tp: 110, fp: 1, unsure: 0, distinctOrgs: 8 }, { ruleId: 'a11y:img-alt', tp: 20, fp: 0, unsure: 0, distinctOrgs: 8 }, { ruleId: 'lint:low-org-noisy', tp: 2, fp: 20, unsure: 0, distinctOrgs: 2 }] });
    assert.deepEqual([plan.status, plan.humanReviewQueue.length, plan.demotions.map((d) => [d.ruleId, d.from, d.to]), plan.heldOrgFloor.map((h) => h.ruleId)], ['PASSED', 0, [['lint:noisy-style', 'proven', 'warning']], ['lint:low-org-noisy']]);
    const byId = new Map(plan.updatedStanding.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('lint:noisy-style').standing, byId.get('lint:noisy-style').demoted, byId.get('lint:noisy-style').lowerBound], ['warning', true, 0.9542]);
    assert.equal(byId.get('lint:noisy-style').telemetryDemotion.source, 'adr-025-field-labels');
    assert.deepEqual([byId.get('a11y:html-lang').standing, byId.get('a11y:img-alt').standing, byId.get('lint:low-org-noisy').standing], ['proven', 'proven', 'proven']);
    assert.deepEqual(plan.updatedStanding.counts, { proven: 3, warning: 1, unproven: 0, total: 4 });
    assert.equal(evaluateStandingRatchet(ledger, plan.updatedStanding).status, 'PASSED');
  });

  it('integrates cleanly with Stage 3 shadow precision aggregator output', () => {
    const ledger = makeStandingLedger([makeRule('lint:noisy-style'), makeRule('secrets:aws-key', { module: 'secrets' })]);
    const sha = 'a'.repeat(40);
    const rows = Array.from({ length: 24 }, (_, i) => [
      { findingId: `f1_${i.toString(16).padStart(32, '0')}`, ruleId: 'lint:noisy-style', tenant: `org-${i % 6}`, repository: `org-${i % 6}/svc`, mergeSha: sha, label: 'fp', evidence: 'gatetestignore', trusted: true },
      { findingId: `f1_${(i + 100).toString(16).padStart(32, '0')}`, ruleId: 'secrets:aws-key', tenant: `org-${i % 6}`, repository: `org-${i % 6}/svc`, mergeSha: sha, label: 'fp', evidence: 'gatetestignore', trusted: true },
    ]).flat();
    const shadow = buildShadowPrecisionReport(rows, { standingByRule: new Map(ledger.rules.map((r) => [r.ruleId, r])) });
    const plan = planLabelDemotions(ledger, shadow);
    assert.equal(plan.status, 'PASSED');
    assert.deepEqual(plan.demotions.map((d) => d.ruleId), ['lint:noisy-style']);
    assert.deepEqual(plan.humanReviewQueue.map((h) => h.ruleId), ['secrets:aws-key']);
  });
});

describe('Control 2: never promote & invariant verification', () => {
  it('never promotes unproven/warning rules with 100/100 TP, never adds unknown rules, and blocks promotion tampering', () => {
    const ledger = makeStandingLedger([
      makeRule('quality:unproven-perfect', { standing: 'unproven', n: 5, tp: 5, fp: 0, lowerBound: 0.5655, controlPair: false, controlPairs: 0 }),
      makeRule('quality:warning-perfect', { standing: 'warning', n: 25, tp: 24, fp: 1, lowerBound: 0.8046 }),
      makeRule('secrets:api-token', { module: 'secrets', standing: 'proven' }),
    ]);
    const plan = planLabelDemotions(ledger, { status: 'ok', rules: [{ ruleId: 'quality:unproven-perfect', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20 }, { ruleId: 'quality:warning-perfect', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20 }, { ruleId: 'brand-new:rule', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20 }] });
    assert.deepEqual([plan.status, plan.demotions.length, plan.updatedStanding.rules.length], ['PASSED', 0, 3]);
    const byId = new Map(plan.updatedStanding.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('quality:unproven-perfect').standing, byId.get('quality:unproven-perfect').lowerBound], ['unproven', 0.5655]);
    assert.deepEqual([byId.get('quality:warning-perfect').standing, byId.get('quality:warning-perfect').lowerBound], ['warning', 0.8046]);
    assert.equal(byId.has('brand-new:rule'), false);

    const rejected = planLabelDemotions(ledger, { status: 'ok', rules: [{ ruleId: 'quality:warning-perfect', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20, recommendedStanding: 'proven', action: 'promote_to_proven' }] });
    assert.equal(rejected.status, 'NOT_CHECKED');
    assert.match(rejected.reason, /^promotion_attempt_rejected/);
    assert.equal(verifyDemoteOnlyInvariant(ledger, makeStandingLedger([ledger.rules[0], { ...ledger.rules[1], standing: 'proven' }, ledger.rules[2]])).ok, false);
    assert.equal(verifyDemoteOnlyInvariant(ledger, makeStandingLedger([ledger.rules[0], { ...ledger.rules[1], lowerBound: 0.99 }, ledger.rules[2]])).ok, false);
    assert.match(verifyDemoteOnlyInvariant(ledger, makeStandingLedger([ledger.rules[0], ledger.rules[1], { ...ledger.rules[2], standing: 'warning' }])).reason, /^protected_family_auto_demoted/);
  });
});

describe('Control 3: protected-family human-review queue guard', () => {
  it('never auto-demotes secrets/secret-scan/credentials/injection/supply-chain while demoting non-protected control with identical counts', () => {
    const protectedIds = ['credentials:hardcoded-pw', 'dependencies:bad-pkg', 'secret-scan:generic-key', 'secrets:aws-key', 'sqli:concat'];
    const ledger = makeStandingLedger([
      makeRule('credentials:hardcoded-pw', { module: null }), makeRule('dependencies:bad-pkg', { module: 'dependencies' }),
      makeRule('secret-scan:generic-key', { module: null }), makeRule('secrets:aws-key', { module: 'secrets' }),
      makeRule('sql:drop-table', { module: 'sqlSafety' }), makeRule('sqli:concat', { module: 'liveSqlInjection' }),
    ]);
    const identical = { tp: 2, fp: 18, unsure: 2, distinctOrgs: 8 };
    const plan = planLabelDemotions(ledger, { status: 'ok', rules: ['sqli:concat', 'secrets:aws-key', 'sql:drop-table', 'secret-scan:generic-key', 'credentials:hardcoded-pw', 'dependencies:bad-pkg'].map((ruleId) => ({ ruleId, ...identical })) });
    assert.equal(plan.status, 'PASSED');
    assert.deepEqual(plan.demotions.map((d) => d.ruleId), ['sql:drop-table']);
    assert.deepEqual(plan.humanReviewQueue.map((h) => h.ruleId), protectedIds);
    const expectedUpper = Math.round(wilsonUpperBound(2, 22) * 10000) / 10000;
    for (const item of plan.humanReviewQueue) {
      assert.deepEqual([item.tp, item.fp, item.unsure, item.samples, item.wilsonUpper], [2, 18, 2, 22, expectedUpper]);
      assert.match(item.reason, /^protected_family_human_queue_only:/);
    }
    const byId = new Map(plan.updatedStanding.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('sql:drop-table').standing, byId.get('sql:drop-table').demoted], ['warning', true]);
    for (const id of protectedIds) assert.deepEqual([byId.get(id).standing, byId.get(id).demoted], ['proven', false]);
  });
});

describe('Control 4: three-state honesty, determinism, dry-run default, and atomic --write CLI', () => {
  let tmpDir; let standingPath; let precisionPath; let queuePath; let initialStandingText;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f223-demote-'));
    [standingPath, precisionPath, queuePath] = ['rule-standing.json', 'field-precision.json', 'human-review-queue.json'].map((f) => path.join(tmpDir, f));
    initialStandingText = renderStandingLedger(makeStandingLedger([makeRule('a11y:html-lang', { module: 'accessibility' }), makeRule('lint:noisy-style'), makeRule('secrets:aws-key', { module: 'secrets' })]));
    fs.writeFileSync(standingPath, initialStandingText, 'utf8');
    fs.writeFileSync(precisionPath, JSON.stringify({ status: 'ok', generatedAt: new Date().toISOString(), rules: [{ ruleId: 'lint:noisy-style', tp: 3, fp: 17, unsure: 0, distinctOrgs: 6 }, { ruleId: 'secrets:aws-key', tp: 3, fp: 17, unsure: 0, distinctOrgs: 6 }, { ruleId: 'a11y:html-lang', tp: 80, fp: 0, unsure: 0, distinctOrgs: 8 }] }, null, 2));
  });
  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('fails closed (NOT_CHECKED, exit 2) on missing, malformed, empty, stale, symlink, and conflicting inputs', () => {
    const [badJson, emptyRules, staleFile, notOkFile, symStanding] = ['bad.json', 'empty.json', 'stale.json', 'not-ok.json', 'sym.json'].map((f) => path.join(tmpDir, f));
    fs.writeFileSync(badJson, '{broken-json');
    fs.writeFileSync(emptyRules, JSON.stringify({ status: 'ok', rules: [] }));
    fs.writeFileSync(staleFile, JSON.stringify({ status: 'ok', generatedAt: '2020-01-01T00:00:00Z', rules: [{ ruleId: 'lint:noisy-style', tp: 3, fp: 17, unsure: 0, distinctOrgs: 6 }] }));
    fs.writeFileSync(notOkFile, JSON.stringify({ status: 'not_checked', reason: 'db_down', rules: [] }));
    fs.symlinkSync(standingPath, symStanding);
    for (const [args, reasonRe] of [
      [['--precision', path.join(tmpDir, 'missing.json'), '--standing', standingPath], /^precision_unreadable:/],
      [['--precision', badJson, '--standing', standingPath], /^precision_unreadable:/],
      [['--precision', emptyRules, '--standing', standingPath], /^empty_precision_rules$/],
      [['--precision', staleFile, '--standing', standingPath], /^stale_precision_report$/],
      [['--precision', notOkFile, '--standing', standingPath], /^precision_report_not_ok:/],
      [['--precision', precisionPath, '--standing', standingPath, '--dry-run', '--write'], /^conflicting_mode_flags$/],
      [['--precision', precisionPath, '--standing', standingPath, '--write', '--queue-out', standingPath], /^refusing_queue_overwrite_of_standing_ledger$/],
      [['--precision', precisionPath, '--standing', symStanding, '--write'], /^refusing_symlink_output$/],
    ]) {
      const res = runCli(args);
      assert.equal(res.status, 2, args.join(' '));
      const err = JSON.parse(res.stderr);
      assert.equal(err.status, 'NOT_CHECKED');
      assert.match(err.reason, reasonRe);
    }
    assert.equal(fs.readFileSync(standingPath, 'utf8'), initialStandingText);
    assert.equal(fs.existsSync(queuePath), false);
  });

  it('defaults to --dry-run (byte-identical standing, no queue), atomically updates with --write, and stays deterministic on real rule-standing.json', () => {
    const dryRes = runCli(['--precision', precisionPath, '--standing', standingPath, '--queue-out', queuePath]);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryOut = JSON.parse(dryRes.stdout);
    assert.deepEqual([dryOut.status, dryOut.mode, dryOut.applied, dryOut.demotions.map((d) => d.ruleId), dryOut.humanReviewQueue.map((h) => h.ruleId)], ['PASSED', 'dry-run', false, ['lint:noisy-style'], ['secrets:aws-key']]);
    assert.equal(fs.readFileSync(standingPath, 'utf8'), initialStandingText);
    assert.equal(fs.existsSync(queuePath), false);

    const writeRes = runCli(['--precision', precisionPath, '--standing', standingPath, '--queue-out', queuePath, '--write']);
    assert.equal(writeRes.status, 0, writeRes.stderr);
    const writeOut = JSON.parse(writeRes.stdout);
    assert.deepEqual([writeOut.status, writeOut.mode, writeOut.applied, writeOut.standingUpdated, writeOut.queueWritten], ['PASSED', 'write', true, true, true]);
    const updated = JSON.parse(fs.readFileSync(standingPath, 'utf8'));
    const byId = new Map(updated.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('lint:noisy-style').standing, byId.get('lint:noisy-style').demoted, byId.get('secrets:aws-key').standing, byId.get('a11y:html-lang').standing], ['warning', true, 'proven', 'proven']);
    assert.deepEqual(updated.counts, { proven: 2, warning: 1, unproven: 0, total: 3 });
    const queue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
    assert.deepEqual([queue.status, queue.totalQueued, queue.humanReviewQueue[0].ruleId], ['PASSED', 1, 'secrets:aws-key']);
    assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp')), []);

    const realStanding = JSON.parse(fs.readFileSync(REAL_STANDING, 'utf8'));
    const entries = [{ ruleId: 'a11y:html-lang', tp: 2, fp: 18, unsure: 0, distinctOrgs: 6 }, { ruleId: 'dependencies:wildcard-dependency', tp: 2, fp: 18, unsure: 0, distinctOrgs: 6 }];
    const [p1, p2] = [planLabelDemotions(realStanding, { status: 'ok', rules: entries }), planLabelDemotions(realStanding, { status: 'ok', rules: [...entries].reverse() })];
    assert.equal(renderStandingLedger(p1.updatedStanding), renderStandingLedger(p2.updatedStanding));
    assert.deepEqual([p1.demotions.map((d) => d.ruleId), p1.humanReviewQueue.map((h) => h.ruleId)], [['a11y:html-lang'], ['dependencies:wildcard-dependency']]);
    assert.equal(evaluateStandingRatchet(realStanding, p1.updatedStanding).status, 'PASSED');
  });
});
