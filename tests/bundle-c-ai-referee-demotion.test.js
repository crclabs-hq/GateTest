'use strict';

/**
 * Bundle C-AI end-to-end control tests:
 *   - GT-F.329: BYOK demote-only AI referee wired into GateTestRunner via runner-ai-referee.js
 *   - GT-S.12: rule-demotion.js absorbed into rule-standing.js / standing-ledger-eval.js
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

process.env.GATETEST_NO_TELEMETRY = '1';

const ROOT = path.join(__dirname, '..');
const { GateTestRunner, TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const { GateTestConfig } = require(path.join(ROOT, 'src', 'core', 'config.js'));
const { resolveAiRefereeConfig } = require(path.join(ROOT, 'src', 'core', 'runner-ai-referee.js'));
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const ruleDemotion = require(path.join(ROOT, 'src', 'core', 'rule-demotion.js'));
const { createStandingEvaluator } = require(path.join(ROOT, 'src', 'core', 'standing-ledger-eval.js'));

const REAL_DEMOTIONS_PATH = standing.DEFAULT_DEMOTION_PATH;
const originalDemotionsExisted = fs.existsSync(REAL_DEMOTIONS_PATH);
const originalDemotionsBytes = originalDemotionsExisted ? fs.readFileSync(REAL_DEMOTIONS_PATH) : null;

function restoreDemotions() {
  if (originalDemotionsExisted) fs.writeFileSync(REAL_DEMOTIONS_PATH, originalDemotionsBytes);
  else if (fs.existsSync(REAL_DEMOTIONS_PATH)) fs.unlinkSync(REAL_DEMOTIONS_PATH);
  standing._resetCache();
}

afterEach(() => {
  restoreDemotions();
});

function makeProject(files = {}) {
  const dir = makeTempDir('gt-bundle-c-ai-');
  const all = { 'package.json': '{"name":"fixture","version":"1.0.0"}\n', 'src/app.js': 'const x = 1;\nmodule.exports = x;\n', ...files };
  for (const [rel, body] of Object.entries(all)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

function makeStubModule(name, checks) {
  return {
    name,
    async run(result) {
      for (const c of checks) result.addCheck(c.name, c.passed === true, c.details || {});
    },
  };
}

function runWithStubs({ files = {}, modules = {}, runnerOpts = {} }) {
  const root = makeProject(files);
  const config = new GateTestConfig(root);
  const runner = new GateTestRunner(config, { enforceStanding: false, ...runnerOpts });
  for (const [name, checks] of Object.entries(modules)) {
    runner.register(name, makeStubModule(name, checks));
  }
  return runner.run(Object.keys(modules));
}

describe('GT-F.329: BYOK demote-only AI referee wired into GateTestRunner', () => {
  it('control: off by default — zero referee activity, summary.aiReferee omitted, blockers stay BLOCKED', async () => {
    const summary = await runWithStubs({
      modules: {
        security: [{ name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 1, message: 'SQLi', confidence: 0.95 } }],
      },
    });
    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.equal(summary.aiReferee, undefined);
    assert.equal(summary.checks.blockingErrors, 1);
    assert.equal(summary.results[0].checks[0].refereeStatus, undefined);
  });

  it('control: opt-in precedence (option > env > config) and untrusted withholding of gate.aiReferee', async () => {
    assert.equal(resolveAiRefereeConfig({ env: {} }).enabled, false);
    assert.deepEqual(
      { enabled: resolveAiRefereeConfig({ env: { GATETEST_AI_REFEREE: '1' } }).enabled, source: resolveAiRefereeConfig({ env: { GATETEST_AI_REFEREE: '1' } }).source },
      { enabled: true, source: 'env' },
    );
    assert.equal(resolveAiRefereeConfig({ options: { aiReferee: false }, env: { GATETEST_AI_REFEREE: '1' } }).enabled, false);

    // Trusted config opt-in activates referee; untrusted scan withholds gate.aiReferee and stays BLOCKED.
    const cfgFiles = { '.gatetest.json': JSON.stringify({ gate: { aiReferee: true } }) };
    const trusted = await runWithStubs({
      files: cfgFiles,
      modules: {
        security: [{ name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 1, message: 'SQLi', confidence: 0.95 } }],
      },
    });
    assert.equal(trusted.gateStatus, 'BLOCKED');
    assert.ok(trusted.aiReferee, 'trusted config enabled referee');
    assert.equal(trusted.aiReferee.source, 'config');
    assert.equal(trusted.aiReferee.status, 'not_checked');
    assert.equal(trusted.aiReferee.reason, 'no_byok_key');

    const untrusted = await runWithStubs({
      files: cfgFiles,
      runnerOpts: { trust: 'untrusted' },
      modules: {
        security: [{ name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 1, message: 'SQLi', confidence: 0.95 } }],
      },
    });
    assert.equal(untrusted.gateStatus, 'BLOCKED');
    assert.equal(untrusted.aiReferee, undefined, 'untrusted scan must withhold committed gate.aiReferee');
    assert.ok(untrusted.trust.withheld.some((w) => w.id === 'configGate' && w.key === 'gate.aiReferee'));
  });

  it('demote-only pair: clear FP demotes to visible warning and opens gate; true blocker stays BLOCKED', async () => {
    const fpOnly = await runWithStubs({
      modules: {
        security: [{ name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 1, message: 'Parameterized query', confidence: 0.95 } }],
      },
      runnerOpts: {
        aiReferee: {
          byokKey: 'byok-test-key',
          judgeFn: async ({ findings }) => ({
            decisions: findings.map((f) => ({ findingId: f.findingId, decision: 'demote', confidence: 0.94, evidence: 'Parameterized placeholder $1' })),
          }),
        },
      },
    });
    assert.equal(fpOnly.gateStatus, 'PASSED');
    assert.equal(fpOnly.checks.blockingErrors, 0);
    assert.equal(fpOnly.checks.warnings, 1);
    assert.equal(fpOnly.results[0].status, 'passed');
    assert.equal(fpOnly.results[0].checks[0].severity, 'warning');
    assert.equal(fpOnly.results[0].checks[0].originalSeverity, 'error');
    assert.equal(fpOnly.results[0].checks[0].refereeStatus, 'demoted');
    assert.equal(fpOnly.findings[0].refereeStatus, 'demoted');
    assert.equal(fpOnly.findings[0].blocking, false);
    assert.deepEqual([fpOnly.aiReferee.status, fpOnly.aiReferee.demoted, fpOnly.aiReferee.confirmed], ['ok', 1, 0]);

    const mixed = await runWithStubs({
      modules: {
        security: [
          { name: 'security:sqli:fp', details: { severity: 'error', file: 'src/app.js', line: 1, message: 'Safe literal', confidence: 0.95 } },
          { name: 'security:sqli:tp', details: { severity: 'error', file: 'src/app.js', line: 2, message: 'Direct req.query concat', confidence: 0.95 } },
        ],
      },
      runnerOpts: {
        aiReferee: {
          byokKey: 'byok-test-key',
          judgeFn: async ({ findings }) => ({
            decisions: findings.map((f) => (
              f.message.includes('Safe literal')
                ? { findingId: f.findingId, decision: 'demote', confidence: 0.95, evidence: 'Constant query literal' }
                : { findingId: f.findingId, decision: 'confirm', confidence: 0.99, evidence: 'Direct untrusted input reaches sink' }
            )),
          }),
        },
      },
    });
    assert.equal(mixed.gateStatus, 'BLOCKED');
    assert.equal(mixed.checks.blockingErrors, 1);
    assert.equal(mixed.checks.warnings, 1);
    assert.deepEqual([mixed.aiReferee.status, mixed.aiReferee.demoted, mixed.aiReferee.confirmed], ['ok', 1, 1]);
  });

  it('adversarial control: planted promote, escalate, and create replies are rejected; warnings stay warnings', async () => {
    const summary = await runWithStubs({
      modules: {
        security: [
          { name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 1, message: 'SQLi', confidence: 0.95 } },
          { name: 'quality:style-note', details: { severity: 'warning', file: 'src/app.js', line: 2, message: 'Style nit', confidence: 0.95 } },
        ],
      },
      runnerOpts: {
        aiReferee: {
          byokKey: 'byok-test-key',
          judgeFn: async ({ findings }) => ({
            decisions: [
              { findingId: findings[0].findingId, decision: 'escalate', severity: 'critical', confidence: 0.99, evidence: 'make critical' },
              { findingId: 'forged-blocker-999', decision: 'create', severity: 'error', blocking: true },
              { findingId: 'warn-never-sent', decision: 'promote', severity: 'error', blocking: true },
            ],
            newFindings: [{ findingId: 'injected-rce', ruleId: 'security:rce', severity: 'error', blocking: true }],
          }),
        },
      },
    });
    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.equal(summary.results[0].checks.length, 2, 'must never create or delete checks');
    assert.equal(summary.results[0].checks[0].severity, 'error');
    assert.equal(summary.results[0].checks[0].refereeStatus, 'not_refereed');
    assert.equal(summary.results[0].checks[1].severity, 'warning', 'warnings are never promoted');
    assert.equal(summary.results[0].checks[1].refereeStatus, undefined);
    assert.ok(summary.aiReferee.rejectedMutations >= 3);
    assert.equal(summary.aiReferee.status, 'not_checked');
  });

  it('fail-closed controls: missing key, offline mode, call cap, gateway error, and ADR-030 secret redaction', async () => {
    const synthSecret = ['sk', 'ant', 'api03', 'RunnerSecretRedaction0123456789ab'].join('-');
    const files = { 'src/app.js': `const k = "${synthSecret}";\ndb.query("SELECT * FROM t WHERE id=$1", [id]);\n` };

    // 1. No BYOK key (even with ANTHROPIC_API_KEY in env) -> fail closed not_checked.
    const noKey = await runWithStubs({
      files,
      modules: { security: [{ name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 2, message: 'SQLi', confidence: 0.95 } }] },
      runnerOpts: { aiReferee: { enabled: true, env: { ANTHROPIC_API_KEY: 'sk-server-must-be-ignored' } } },
    });
    assert.equal(noKey.gateStatus, 'BLOCKED');
    assert.deepEqual([noKey.aiReferee.status, noKey.aiReferee.reason, noKey.aiReferee.keySource], ['not_checked', 'no_byok_key', 'none']);
    assert.equal(noKey.results[0].checks[0].refereeStatus, 'not_refereed');

    // 2. Offline mode -> zero network calls, fail closed not_checked.
    let offlineFetches = 0;
    const offline = await runWithStubs({
      files,
      modules: { security: [{ name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 2, message: 'SQLi', confidence: 0.95 } }] },
      runnerOpts: {
        aiReferee: {
          byokKey: 'byok-offline-key',
          env: { GATETEST_OFFLINE: '1' },
          fetchImpl: async () => { offlineFetches += 1; throw new Error('must not fetch'); },
        },
      },
    });
    assert.deepEqual([offlineFetches, offline.gateStatus, offline.aiReferee.status, offline.aiReferee.reason], [0, 'BLOCKED', 'not_checked', 'offline']);

    // 3. Default ADR-030 gateway path: redacts secret before outbound fetch + honours maxCalls=1 cap.
    const capturedBodies = [];
    const capped = await runWithStubs({
      files,
      modules: {
        security: [
          { name: 'security:sqli:a', details: { severity: 'error', file: 'src/app.js', line: 2, message: 'SQLi A', confidence: 0.95 } },
          { name: 'security:sqli:b', details: { severity: 'error', file: 'src/app.js', line: 2, message: 'SQLi B', confidence: 0.95 } },
        ],
      },
      runnerOpts: {
        aiReferee: {
          byokKey: ['sk', 'ant', 'api03', 'CustomerByokKey0123456789abcdefgh'].join('-'),
          maxCalls: 1,
          env: {},
          fetchImpl: async (_url, init) => {
            capturedBodies.push(init.body);
            const idMatch = /findingId:\s*(ref_chk_\d+)/.exec(init.body);
            const text = JSON.stringify({ decisions: [{ findingId: idMatch[1], decision: 'demote', confidence: 0.96, evidence: 'Parameterized query' }] });
            return { ok: true, status: 200, text: async () => JSON.stringify({ content: [{ type: 'text', text }] }) };
          },
        },
      },
    });
    assert.equal(capturedBodies.length, 1, 'maxCalls=1 cap enforced');
    assert.equal(capturedBodies[0].includes(synthSecret), false, 'ADR-030 gateway must redact secrets before egress');
    assert.ok(capturedBodies[0].includes('[REDACTED:anthropic_key]'));
    assert.equal(capped.gateStatus, 'BLOCKED', 'uncapped finding stays blocking');
    assert.deepEqual([capped.aiReferee.status, capped.aiReferee.demoted, capped.aiReferee.notRefereed], ['partial', 1, 1]);
    assert.equal(capped.results[0].checks[1].refereeReason, 'referee_call_cap_reached');

    // 4. Gateway HTTP 503 -> fail closed not_checked, finding stays BLOCKED.
    const gwDown = await runWithStubs({
      files,
      modules: { security: [{ name: 'security:sqli', details: { severity: 'error', file: 'src/app.js', line: 2, message: 'SQLi', confidence: 0.95 } }] },
      runnerOpts: {
        aiReferee: {
          byokKey: 'byok-key',
          env: {},
          fetchImpl: async () => ({ ok: false, status: 503, text: async () => 'service unavailable' }),
        },
      },
    });
    assert.deepEqual([gwDown.gateStatus, gwDown.aiReferee.status, gwDown.results[0].checks[0].refereeStatus], ['BLOCKED', 'not_checked', 'not_refereed']);
  });
});

describe('GT-S.12: rule-demotion.js folded into rule-standing.js & standing-ledger-eval.js', () => {
  it('single source of truth: rule-demotion delegates to rule-standing; runner & standing-ledger-eval drop direct rule-demotion imports', () => {
    assert.equal(ruleDemotion.applyDemotion, standing.applyDemotion);
    assert.equal(ruleDemotion.loadDemotions, standing.loadDemotions);
    assert.equal(ruleDemotion.activeDemotionCount, standing.activeDemotionCount);
    assert.equal(ruleDemotion.evaluateTelemetryDemotion, standing.evaluateTelemetryDemotion);
    assert.equal(ruleDemotion.DEFAULT_PATH, standing.DEFAULT_DEMOTION_PATH);

    const runnerSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'runner.js'), 'utf8');
    const evalSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'standing-ledger-eval.js'), 'utf8');
    assert.doesNotMatch(runnerSrc, /require\(['"]\.\/rule-demotion['"]\)/);
    assert.doesNotMatch(evalSrc, /require\(['"]\.\/rule-demotion['"]\)/);
  });

  it('control pair: multi-org demotion softens across standingFor, runner, and standing-ledger-eval; 1-org poisoning is refused by all three', () => {
    const ledger = {
      schemaVersion: 1,
      rules: [{ ruleId: 'lint:proven-rule', module: 'lint', n: 100, tp: 100, fp: 0, lowerBound: 0.96, controlPair: true, controlPairs: 1, standing: 'proven' }],
    };
    const ledgerPath = path.join(makeTempDir('gt-s12-unified-'), 'ledger.json');
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger));

    // Positive: >= 5 distinct orgs demotes proven rule cleanly in all three surfaces.
    const validDemotions = {
      'lint:proven-rule': { from: 'error', to: 'warning', reason: 'silenced 30% across 6 orgs', silences: 90, silencedRate: 0.3, sampleSize: 300, distinctOrgs: 6 },
    };
    fs.mkdirSync(path.dirname(REAL_DEMOTIONS_PATH), { recursive: true });
    fs.writeFileSync(REAL_DEMOTIONS_PATH, JSON.stringify({ generatedAt: '2026-12-06T00:00:00Z', status: 'ok', demotions: validDemotions }));
    standing._useLedger(ledgerPath);
    standing._resetDemotionCache();

    const stampValid = standing.standingFor('lint:proven-rule', 'lint');
    assert.equal(stampValid.state, 'warning', 'standingFor steps field-demoted proven rule down to warning');

    const resValid = new TestResult('lint', { enforceStanding: true });
    resValid.addCheck('lint:proven-rule', false, { severity: 'error', file: 'src/a.js', message: 'noisy', confidence: 0.95 });
    assert.equal(resValid.checks[0].severity, 'warning');
    assert.ok(resValid.checks[0].demotedBy);
    assert.equal(resValid.checks[0].standing.state, 'warning');
    assert.equal(resValid.blockingErrorChecks.length, 0);

    const evalValid = createStandingEvaluator({ standingLedger: ledger, demotionMap: { demotions: validDemotions } });
    const dValid = evalValid.resolveRuleDecision('lint:proven-rule', 'error');
    assert.deepEqual([dValid.state, dValid.blocking, dValid.demoted], ['advisory', false, true]);

    // Negative: 1-org telemetry poisoning attack is refused in all three surfaces.
    const poisonedDemotions = {
      'lint:proven-rule': { from: 'error', to: 'warning', reason: 'attacker spam', silences: 1000, silencedRate: 0.99, sampleSize: 1010, distinctOrgs: 1 },
    };
    fs.writeFileSync(REAL_DEMOTIONS_PATH, JSON.stringify({ generatedAt: '2026-12-06T00:00:00Z', status: 'ok', demotions: poisonedDemotions }));
    standing._resetDemotionCache();

    const stampPoisoned = standing.standingFor('lint:proven-rule', 'lint');
    assert.equal(stampPoisoned.state, 'proven', 'standingFor refuses 1-org poisoned demotion');

    const resPoisoned = new TestResult('lint', { enforceStanding: true });
    resPoisoned.addCheck('lint:proven-rule', false, { severity: 'error', file: 'src/a.js', message: 'real', confidence: 0.95 });
    assert.equal(resPoisoned.checks[0].severity, 'error');
    assert.equal(resPoisoned.checks[0].demotedBy, undefined);
    assert.equal(resPoisoned.checks[0].standing.state, 'proven');
    assert.equal(resPoisoned.blockingErrorChecks.length, 1);

    const evalPoisoned = createStandingEvaluator({ standingLedger: ledger, demotionMap: { demotions: poisonedDemotions } });
    const dPoisoned = evalPoisoned.resolveRuleDecision('lint:proven-rule', 'error');
    assert.deepEqual([dPoisoned.state, dPoisoned.blocking, dPoisoned.demoted], ['blocking', true, false]);
  });

  it('control pair: rule below 0.80 bar is not_checked with reason while protected family floors at warning', () => {
    const ledger = {
      schemaVersion: 1,
      rules: [
        { ruleId: 'quality:below-bar', module: 'codeQuality', n: 40, tp: 15, fp: 25, lowerBound: 0.24, controlPair: true, controlPairs: 1, standing: 'unproven' },
        { ruleId: 'secrets:below-bar-key', module: 'secrets', n: 40, tp: 15, fp: 25, lowerBound: 0.24, controlPair: true, controlPairs: 1, standing: 'warning' },
      ],
    };
    const ev = createStandingEvaluator({ standingLedger: ledger });
    const low = ev.resolveRuleDecision('quality:below-bar', 'error');
    const sec = ev.resolveRuleDecision('secrets:below-bar-key', 'error');
    assert.deepEqual([low.state, low.blocking, low.severity], ['not_checked', false, 'info']);
    assert.match(low.printedReason, /\[NOT CHECKED\] quality:below-bar/);
    assert.deepEqual([sec.state, sec.blocking, sec.severity, sec.protectedFamily], ['advisory', false, 'warning', 'secrets']);
  });
});
