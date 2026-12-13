'use strict';
// Control-pair tests for ADR-025 Stage 3 demote-only standing applier & protected-family human-review queue guard (GT-F.223).

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const [fs, os, path, { spawnSync }] = ['node:fs', 'node:os', 'node:path', 'node:child_process'].map(require);
const ROOT = path.resolve(__dirname, '..');
const { planLabelDemotions, verifyDemoteOnlyInvariant, wilsonUpperBound, renderStandingLedger } = require(path.join(ROOT, 'src', 'core', 'finding-labels-demote'));
const { standingFor } = require(path.join(ROOT, 'src', 'core', 'rule-standing'));
const { evaluateStandingRatchet } = require(path.join(ROOT, 'src', 'core', 'standing-ratchet-guard'));
const { buildShadowPrecisionReport } = require(path.join(ROOT, 'scripts', 'generate-label-precision'));
const [CLI, REAL_STANDING] = [path.join(ROOT, 'scripts', 'label-demotions-apply.js'), path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json')];
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000 });
const makeStandingLedger = (rules, extra = {}) => {
  const counts = { proven: 0, warning: 0, unproven: 0, total: rules.length };
  for (const r of rules) counts[r.standing] += 1;
  return { schemaVersion: 1, note: 'fixture', thresholds: { z: 1.96, minJudged: 20, provenBound: 0.95, warningBound: 0.8 }, protectedFamilies: { secrets: ['secrets', 'secretRotation'], 'supply-chain': ['dependencies', 'sbom'], injection: ['crossFileTaint', 'liveSqlInjection', 'liveXss', 'livePathTraversal', 'promptSafety'] }, counts, rules, ...extra };
};
const makeRule = (ruleId, o = {}) => ({ ruleId, module: 'quality', n: 80, tp: 80, fp: 0, lowerBound: 0.9542, controlPair: true, standing: 'proven', reason: 'proven: 80 judged findings, 0 false positives, precision lower bound 0.9542', controlPairs: 1, demoted: false, observed: 5, ...o });

describe('Control 1: demote-only gating, policy floors, idempotency, and shadow bridge', () => {
  it('demotes noisy proven rule once (idempotent with standingFor), holds below org floor, and rejects report floor weakening', () => {
    const ledger = makeStandingLedger([makeRule('a11y:html-lang', { module: 'accessibility' }), makeRule('a11y:img-alt', { module: 'accessibility' }), makeRule('lint:low-org-noisy'), makeRule('lint:noisy-style')]);
    const report = { status: 'ok', thresholds: { minSample: 10, minDistinctOrgs: 5, wilsonBar: 0.95 }, rules: [{ ruleId: 'lint:noisy-style', tp: 4, fp: 16, unsure: 0, distinctOrgs: 6 }, { ruleId: 'a11y:html-lang', tp: 110, fp: 1, unsure: 0, distinctOrgs: 8 }, { ruleId: 'a11y:img-alt', tp: 20, fp: 0, unsure: 0, distinctOrgs: 8 }, { ruleId: 'lint:low-org-noisy', tp: 2, fp: 20, unsure: 0, distinctOrgs: 2 }] };
    const plan = planLabelDemotions(ledger, report);
    assert.deepEqual([plan.status, plan.humanReviewQueue.length, plan.demotions.map((d) => [d.ruleId, d.from, d.to]), plan.heldOrgFloor.map((h) => h.ruleId)], ['PASSED', 0, [['lint:noisy-style', 'proven', 'warning']], ['lint:low-org-noisy']]);
    const byId = new Map(plan.updatedStanding.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('lint:noisy-style').standing, byId.get('lint:noisy-style').demoted, byId.get('lint:noisy-style').lowerBound], ['warning', true, 0.9542]);
    assert.equal(standingFor('lint:noisy-style', 'quality', { ledger: plan.updatedStanding, demotions: false }).state, 'warning');
    assert.deepEqual([byId.get('a11y:html-lang').standing, byId.get('a11y:img-alt').standing, byId.get('lint:low-org-noisy').standing], ['proven', 'proven', 'proven']);
    assert.equal(evaluateStandingRatchet(ledger, plan.updatedStanding).status, 'PASSED');

    const second = planLabelDemotions(plan.updatedStanding, report);
    assert.deepEqual([second.status, second.demotions.length, renderStandingLedger(second.updatedStanding) === renderStandingLedger(plan.updatedStanding)], ['PASSED', 0, true]);
    assert.equal(second.unchanged.find((u) => u.ruleId === 'lint:noisy-style').reason, 'already_demoted');
    assert.equal(standingFor('lint:noisy-style', 'quality', { ledger: second.updatedStanding, demotions: false }).state, 'warning');

    for (const badT of [{ minSample: 1, minDistinctOrgs: 1, wilsonBar: 1 }, { minSample: 10, minDistinctOrgs: 4, wilsonBar: 0.95 }, { minSample: 10, minDistinctOrgs: 5, wilsonBar: 0.99 }, { minSample: 10.5, minDistinctOrgs: 5, wilsonBar: 0.95 }]) {
      const res = planLabelDemotions(ledger, { status: 'ok', thresholds: badT, rules: [{ ruleId: 'a11y:html-lang', tp: 2, fp: 1, unsure: 0, distinctOrgs: 1 }] });
      assert.equal(res.status, 'NOT_CHECKED');
      assert.match(res.reason, /^threshold_below_policy_floor:/);
    }
    assert.equal(planLabelDemotions(ledger, report, { minSample: 10.5 }).status, 'NOT_CHECKED');
  });

  it('integrates with Stage 3 shadow precision aggregator output', () => {
    const ledger = makeStandingLedger([makeRule('lint:noisy-style'), makeRule('secrets:aws-key', { module: 'secrets' })]);
    const sha = 'a'.repeat(40);
    const rows = Array.from({ length: 24 }, (_, i) => [
      { findingId: `f1_${i.toString(16).padStart(32, '0')}`, ruleId: 'lint:noisy-style', tenant: `org-${i % 6}`, repository: `org-${i % 6}/svc`, mergeSha: sha, label: 'fp', evidence: 'gatetestignore', trusted: true },
      { findingId: `f1_${(i + 100).toString(16).padStart(32, '0')}`, ruleId: 'secrets:aws-key', tenant: `org-${i % 6}`, repository: `org-${i % 6}/svc`, mergeSha: sha, label: 'fp', evidence: 'gatetestignore', trusted: true },
    ]).flat();
    const plan = planLabelDemotions(ledger, buildShadowPrecisionReport(rows, { standingByRule: new Map(ledger.rules.map((r) => [r.ruleId, r])) }));
    assert.deepEqual([plan.status, plan.demotions.map((d) => d.ruleId), plan.humanReviewQueue.map((h) => h.ruleId)], ['PASSED', ['lint:noisy-style'], ['secrets:aws-key']]);
  });
});

describe('Control 2: never promote & full structural immutability', () => {
  it('never promotes 100/100 TP rules, blocks promotion payloads, and rejects any structural tampering', () => {
    const ledger = makeStandingLedger([makeRule('quality:unproven-perfect', { standing: 'unproven', n: 5, tp: 5, fp: 0, lowerBound: 0.5655, controlPair: false, controlPairs: 0 }), makeRule('quality:warning-perfect', { standing: 'warning', n: 25, tp: 24, fp: 1, lowerBound: 0.8046, capAtWarning: true }), makeRule('lint:noisy', { module: 'quality', standing: 'proven' }), makeRule('secrets:api-token', { module: 'secrets', standing: 'proven' })]);
    const plan = planLabelDemotions(ledger, { status: 'ok', rules: [{ ruleId: 'quality:unproven-perfect', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20 }, { ruleId: 'quality:warning-perfect', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20 }, { ruleId: 'brand-new:rule', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20 }] });
    assert.deepEqual([plan.status, plan.demotions.length, plan.updatedStanding.rules.length], ['PASSED', 0, 4]);
    for (const badRec of ['proven', 'PROVEN', 'blocking', 'BLOCKING']) assert.match(planLabelDemotions(ledger, { status: 'ok', rules: [{ ruleId: 'quality:warning-perfect', tp: 100, fp: 0, unsure: 0, distinctOrgs: 20, recommendedStanding: badRec }] }).reason, /^promotion_attempt_rejected/);
    const baseDem = { ...ledger.rules[2], standing: 'warning', demoted: true };
    const r = ledger.rules;
    for (const [mutated, re] of [
      [makeStandingLedger([r[0], { ...r[1], standing: 'proven' }, r[2], r[3]]), /^promotion_detected/],
      [makeStandingLedger([r[0], { ...r[1], lowerBound: 0.99 }, r[2], r[3]]), /^unchanged_rule_mutated/],
      [makeStandingLedger([r[0], { ...r[1], capAtWarning: false }, r[2], r[3]]), /^unchanged_rule_mutated/],
      [makeStandingLedger([r[0], r[1], { ...baseDem, tp: 99 }, r[3]]), /^demoted_rule_field_mutated/],
      [makeStandingLedger([r[0], r[1], { ...baseDem, controlPairs: 0 }, r[3]]), /^demoted_rule_field_mutated/],
      [makeStandingLedger([r[0], r[1], { ...baseDem, lowerBound: null }, r[3]]), /^demoted_rule_field_mutated/],
      [makeStandingLedger([r[0], r[1], { ...baseDem, demoted: false }, r[3]]), /^demoted_flag_missing/],
      [makeStandingLedger([r[0], r[1], r[2], { ...r[3], standing: 'warning', demoted: true }]), /^protected_family_auto_demoted/],
      [makeStandingLedger(r, { thresholds: { z: 1.96, minJudged: 5, provenBound: 0.5, warningBound: 0.5 } }), /^top_level_metadata_mutated/],
      [makeStandingLedger(r, { protectedFamilies: {} }), /^top_level_metadata_mutated/],
      [{ ...ledger, counts: { proven: 0, warning: 0, unproven: 0, total: 0 } }, /^counts_mismatch/],
    ]) {
      const check = verifyDemoteOnlyInvariant(ledger, mutated);
      assert.equal(check.ok, false, `expected failure for ${re}`);
      assert.match(check.reason, re);
    }
  });
});

describe('Control 3: protected-family human-review queue guard & bypass closures', () => {
  it('protects compound prefixes, entry.protectedFamily, and entry.module without false-matching sql:drop-table', () => {
    const protectedIds = ['credential-leak:foo', 'credentials:hardcoded-pw', 'custom:entry-fam', 'custom:entry-mod', 'dependencies:bad-pkg', 'secret-scan:generic-key', 'secret-scanner:foo', 'secrets:aws-key', 'shell-injection:foo', 'sqli:concat', 'supply-chain-audit:foo'];
    const ledger = makeStandingLedger([makeRule('credential-leak:foo', { module: null }), makeRule('credentials:hardcoded-pw', { module: null }), makeRule('custom:entry-fam', { module: 'security' }), makeRule('custom:entry-mod', { module: 'security' }), makeRule('dependencies:bad-pkg', { module: 'dependencies' }), makeRule('secret-scan:generic-key', { module: null }), makeRule('secret-scanner:foo', { module: null }), makeRule('secrets:aws-key', { module: 'secrets' }), makeRule('shell-injection:foo', { module: null }), makeRule('sql:drop-table', { module: 'sqlSafety' }), makeRule('sqli:concat', { module: 'liveSqlInjection' }), makeRule('supply-chain-audit:foo', { module: null })]);
    const id = { tp: 2, fp: 18, unsure: 2, distinctOrgs: 8 };
    const plan = planLabelDemotions(ledger, { status: 'ok', rules: [...protectedIds.filter((x) => !x.startsWith('custom:')).map((ruleId) => ({ ruleId, ...id })), { ruleId: 'custom:entry-fam', protectedFamily: 'secret-scan', ...id }, { ruleId: 'custom:entry-mod', module: 'secrets', ...id }, { ruleId: 'sql:drop-table', ...id }] });
    assert.deepEqual([plan.status, plan.demotions.map((d) => d.ruleId), plan.humanReviewQueue.map((h) => h.ruleId)], ['PASSED', ['sql:drop-table'], protectedIds]);
    const expectedUpper = Math.round(wilsonUpperBound(2, 22) * 10000) / 10000;
    for (const item of plan.humanReviewQueue) assert.deepEqual([item.tp, item.fp, item.unsure, item.samples, item.wilsonUpper], [2, 18, 2, 22, expectedUpper]);
    const byId = new Map(plan.updatedStanding.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('sql:drop-table').standing, byId.get('sql:drop-table').demoted], ['warning', true]);
    for (const pid of protectedIds) assert.deepEqual([byId.get(pid).standing, byId.get(pid).demoted], ['proven', false]);
  });
});

describe('Control 4: fail-closed validation, dry-run default, symlink preflight, atomic --write, and determinism', () => {
  let tmpDir; let standingPath; let precisionPath; let queuePath; let initialStandingText;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f223-demote-'));
    [standingPath, precisionPath, queuePath] = ['rule-standing.json', 'field-precision.json', 'human-review-queue.json'].map((f) => path.join(tmpDir, f));
    initialStandingText = renderStandingLedger(makeStandingLedger([makeRule('a11y:html-lang', { module: 'accessibility' }), makeRule('lint:noisy-style'), makeRule('secrets:aws-key', { module: 'secrets' })]));
    fs.writeFileSync(standingPath, initialStandingText, 'utf8');
    fs.writeFileSync(precisionPath, JSON.stringify({ status: 'ok', generatedAt: new Date().toISOString(), rules: [{ ruleId: 'lint:noisy-style', tp: 3, fp: 17, unsure: 0, distinctOrgs: 6 }, { ruleId: 'secrets:aws-key', tp: 3, fp: 17, unsure: 0, distinctOrgs: 6 }, { ruleId: 'a11y:html-lang', tp: 80, fp: 0, unsure: 0, distinctOrgs: 8 }] }, null, 2));
  });
  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('fails closed on invalid weighted counts, bad opts.now, minimal renderStandingLedger, and symlinked --queue-out preflight', () => {
    const ledger = makeStandingLedger([makeRule('lint:noisy-style')]);
    assert.match(planLabelDemotions(ledger, { status: 'ok', rules: [{ ruleId: 'lint:noisy-style', tp: 2, fp: 10, unsure: 0, distinctOrgs: 6, weightedTp: 2, weightedFp: 15, effectiveN: 17 }] }).reason, /^malformed_weighted_counts/);
    assert.match(planLabelDemotions(ledger, { status: 'ok', rules: [{ ruleId: 'lint:noisy-style', tp: 2, fp: 10, unsure: 0, distinctOrgs: 6, weightedTp: 1, weightedFp: 1, effectiveN: 10 }] }).reason, /^malformed_weighted_counts/);
    assert.equal(planLabelDemotions(ledger, { status: 'ok', generatedAt: '2026-12-01T00:00:00Z', rules: [{ ruleId: 'lint:noisy-style', tp: 2, fp: 18, unsure: 0, distinctOrgs: 6 }] }, { now: 'not-a-date' }).reason, 'invalid_now_option');
    assert.equal(planLabelDemotions(ledger, { status: 'ok', generatedAt: '2026-12-01T00:00:00Z', rules: [{ ruleId: 'lint:noisy-style', tp: 2, fp: 18, unsure: 0, distinctOrgs: 6 }] }, { now: '2026-12-05T00:00:00Z' }).status, 'PASSED');
    assert.equal(JSON.parse(renderStandingLedger({ rules: [makeRule('lint:noisy-style')] })).rules.length, 1);

    const [badJson, emptyRules, staleFile, symStanding, symQueue] = ['bad.json', 'empty.json', 'stale.json', 'sym-s.json', 'sym-q.json'].map((f) => path.join(tmpDir, f));
    fs.writeFileSync(badJson, '{broken-json'); fs.writeFileSync(emptyRules, JSON.stringify({ status: 'ok', rules: [] }));
    fs.writeFileSync(staleFile, JSON.stringify({ status: 'ok', generatedAt: '2020-01-01T00:00:00Z', rules: [{ ruleId: 'lint:noisy-style', tp: 3, fp: 17, unsure: 0, distinctOrgs: 6 }] }));
    fs.symlinkSync(standingPath, symStanding); fs.symlinkSync(path.join(tmpDir, 'target-q.json'), symQueue);
    for (const [args, re] of [
      [['--precision', path.join(tmpDir, 'missing.json'), '--standing', standingPath], /^precision_unreadable:/],
      [['--precision', badJson, '--standing', standingPath], /^precision_unreadable:/],
      [['--precision', emptyRules, '--standing', standingPath], /^empty_precision_rules$/],
      [['--precision', staleFile, '--standing', standingPath], /^stale_precision_report$/],
      [['--precision', precisionPath, '--standing', standingPath, '--dry-run', '--write'], /^conflicting_mode_flags$/],
      [['--precision', precisionPath, '--standing', standingPath, '--write', '--queue-out', standingPath], /^refusing_queue_overwrite_of_standing_ledger$/],
      [['--precision', precisionPath, '--standing', symStanding, '--write'], /^refusing_symlink_output$/],
      [['--precision', precisionPath, '--standing', standingPath, '--queue-out', symQueue, '--write'], /^refusing_symlink_output$/],
    ]) {
      const res = runCli(args);
      assert.equal(res.status, 2, args.join(' '));
      assert.equal(JSON.parse(res.stderr).status, 'NOT_CHECKED');
      assert.match(JSON.parse(res.stderr).reason, re);
    }
    assert.equal(fs.readFileSync(standingPath, 'utf8'), initialStandingText);
    assert.equal(fs.existsSync(queuePath), false);
  });

  it('defaults to --dry-run, atomically updates with --write, and stays deterministic on real rule-standing.json', () => {
    const dryRes = runCli(['--precision', precisionPath, '--standing', standingPath, '--queue-out', queuePath]);
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const dryOut = JSON.parse(dryRes.stdout);
    assert.deepEqual([dryOut.status, dryOut.mode, dryOut.applied, dryOut.demotions.map((d) => d.ruleId), dryOut.humanReviewQueue.map((h) => h.ruleId)], ['PASSED', 'dry-run', false, ['lint:noisy-style'], ['secrets:aws-key']]);
    assert.equal(fs.readFileSync(standingPath, 'utf8'), initialStandingText);
    assert.equal(fs.existsSync(queuePath), false);

    const writeRes = runCli(['--precision', precisionPath, '--standing', standingPath, '--queue-out', queuePath, '--write']);
    assert.equal(writeRes.status, 0, writeRes.stderr);
    const updated = JSON.parse(fs.readFileSync(standingPath, 'utf8'));
    const byId = new Map(updated.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('lint:noisy-style').standing, byId.get('lint:noisy-style').demoted, byId.get('secrets:aws-key').standing, updated.counts.proven], ['warning', true, 'proven', 2]);
    assert.deepEqual(JSON.parse(fs.readFileSync(queuePath, 'utf8')).humanReviewQueue.map((h) => h.ruleId), ['secrets:aws-key']);
    assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp')), []);

    const realStanding = JSON.parse(fs.readFileSync(REAL_STANDING, 'utf8'));
    const entries = [{ ruleId: 'a11y:html-lang', tp: 2, fp: 18, unsure: 0, distinctOrgs: 6 }, { ruleId: 'dependencies:wildcard-dependency', tp: 2, fp: 18, unsure: 0, distinctOrgs: 6 }];
    const [p1, p2] = [planLabelDemotions(realStanding, { status: 'ok', rules: entries }), planLabelDemotions(realStanding, { status: 'ok', rules: [...entries].reverse() })];
    assert.equal(renderStandingLedger(p1.updatedStanding), renderStandingLedger(p2.updatedStanding));
    assert.deepEqual([p1.demotions.map((d) => d.ruleId), p1.humanReviewQueue.map((h) => h.ruleId)], [['a11y:html-lang'], ['dependencies:wildcard-dependency']]);
    assert.equal(evaluateStandingRatchet(realStanding, p1.updatedStanding).status, 'PASSED');
  });
});
