'use strict';

/**
 * GT-F.93: committed softening is not evidence for a stranger.
 *
 * A repository can commit inputs that lower its own findings or grade: a
 * `.gatetestignore`, an `ignore` list in `.gatetest.json`, a baseline, an
 * accepted-risk list, a `.gatetest/memory.json` the noise model reads as "the
 * team keeps dismissing this module". For the owner's own CLI or CI run that is
 * the false-positive control (trusted, today's behaviour). On the free public
 * PR comment, a public grade and a hosted scan of a repository nobody proved
 * the requester owns, it is the author grading their own homework (untrusted:
 * ignored, and the report says how much was not applied).
 *
 * Every rule has its control pair (Doctrine #3): the softening bites when
 * trusted, the identical fixture is blind to it when untrusted and says so, and
 * a fixture with no softening says nothing at all.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');
const trust = require('../src/core/trust-context');
const flaky = require('../src/core/flaky-ledger');
const publicComment = require('../lib/public-pr-comment');
const action = require('../scripts/post-scan-summary-comment');
const callback = require('../website/app/lib/github-callback.js');
const engineRunner = require('../website/app/lib/cli-engine-runner.js');

const EVAL_SOURCE = "'use strict';\nfunction run(input) { return eval(input); }\nmodule.exports = { run };\n";

/** A repository with exactly one blocking `security` finding and nothing softening it. */
function repo() {
  const root = makeTempDir('gt-f93-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"f93","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), EVAL_SOURCE);
  return root;
}

function commit(root, rel, text) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
}

/** The committed memory.json of a team that keeps dismissing `security`: crosses every noise-model threshold. */
const NOISY_MEMORY = { version: 2, scanCount: 10, modules: { security: { runs: 10, fires: 9, fireRate: 0.9, suppressions: 10 } }, suppressions: {} };

async function scanOf(root, options = {}) {
  const prev = process.exitCode;
  try {
    return await new GateTest(root, { silent: true, ...options }).init().runModule('security');
  } finally {
    process.exitCode = prev;
  }
}

/** One committed softener per case: how to plant it, and what it does to the gate when believed. */
const SOFTENERS = [
  { id: 'ignore', label: '.gatetestignore', plant: (r) => commit(r, '.gatetestignore', 'security\n') },
  { id: 'ignore', label: '.gatetest.json ignore', plant: (r) => commit(r, '.gatetest.json', { ignore: ['security'] }) },
  { id: 'ignore', label: 'a path glob in .gatetestignore', plant: (r) => commit(r, '.gatetestignore', 'src/**\n') },
  { id: 'noise', label: '.gatetest/memory.json', plant: (r) => commit(r, '.gatetest/memory.json', NOISY_MEMORY) },
];

describe('the trust context: one definition', () => {
  it('defaults to trusted: the CLI and the owner CI Action are unchanged', () => {
    assert.deepEqual(trust.resolveTrust({}, {}), { mode: 'trusted', untrusted: false, reason: null });
    assert.equal(trust.resolveTrust(undefined, {}).mode, 'trusted');
    assert.equal(trust.resolveTrust({ trust: 'trusted' }, {}).mode, 'trusted');
    assert.equal(trust.resolveTrust({}, { GATETEST_TRUST: 'trusted' }).mode, 'trusted');
    assert.equal(trust.resolveTrust({}, { GATETEST_TRUST: '' }).mode, 'trusted', 'empty is unset');
  });

  it('is untrusted when the caller, the environment or a hosted run says so', () => {
    assert.equal(trust.resolveTrust({ trust: 'untrusted' }, {}).mode, 'untrusted');
    assert.equal(trust.resolveTrust({}, { GATETEST_TRUST: 'untrusted' }).mode, 'untrusted');
    assert.equal(trust.resolveTrust({ hosted: true }, {}).mode, 'untrusted', 'a hosted scan has no proof of ownership');
    assert.match(trust.resolveTrust({ hosted: true }, {}).reason, /not proven to own/);
  });

  it('only tightens: the environment cannot relax a hosted or explicit untrusted scan, a caller that proved ownership can relax hosted', () => {
    assert.equal(trust.resolveTrust({ trust: 'untrusted' }, { GATETEST_TRUST: 'trusted' }).mode, 'untrusted');
    assert.equal(trust.resolveTrust({ hosted: true }, { GATETEST_TRUST: 'trusted' }).mode, 'untrusted');
    assert.equal(trust.resolveTrust({ hosted: true, trust: 'trusted' }, {}).mode, 'trusted');
    assert.equal(trust.resolveTrust({ hosted: true, trust: 'trusted' }, { GATETEST_TRUST: 'untrusted' }).mode, 'untrusted');
  });

  it('fails closed on a value that is neither word', () => {
    assert.equal(trust.resolveTrust({ trust: 'trustd' }, {}).mode, 'untrusted');
    assert.equal(trust.resolveTrust({}, { GATETEST_TRUST: 'untrustd' }).mode, 'untrusted');
    assert.equal(trust.resolveTrust({ trust: true }, {}).mode, 'untrusted');
  });

  it('lists every committed input once, and the disclosure is silent only when there is nothing to say', () => {
    assert.deepEqual(trust.COMMITTED_SOFTENING.map((s) => s.id), ['ignore', 'baseline', 'acceptedRisks', 'noise', 'flaky']);
    const untrusted = trust.buildTrustRecord(trust.resolveTrust({ trust: 'untrusted' }, {}), { ignore: 2, noise: 1 });
    assert.equal(untrusted.total, 3);
    assert.match(untrusted.disclosure, /was not applied \(3 rules\)/);
    const none = trust.buildTrustRecord(trust.resolveTrust({ trust: 'untrusted' }, {}), {});
    assert.equal(none.total, 0);
    assert.equal(none.disclosure, null, 'control: nothing committed, nothing to disclose');
    assert.equal(trust.disclosureSentence(null), null);
  });
});

describe('the engine: the same committed softening, trusted and untrusted', () => {
  for (const s of SOFTENERS) {
    it(`${s.label}: trusted it softens the gate; untrusted it is ignored and disclosed`, async () => {
      const root = repo();
      s.plant(root);

      const owner = await scanOf(root);
      assert.equal(owner.trust.mode, 'trusted');
      assert.equal(owner.checks.blockingErrors, 0, 'trusted: the owner\'s own softening is honoured, unchanged');
      assert.equal(owner.gateStatus, 'PASSED');
      assert.ok(owner.trust.softeningApplied, 'trusted: said how much was applied');
      assert.ok(owner.trust.counts[s.id] > 0, `trusted: ${s.id} counted`);

      const stranger = await scanOf(root, { trust: 'untrusted' });
      assert.equal(stranger.trust.mode, 'untrusted');
      assert.equal(stranger.checks.blockingErrors, 1, 'untrusted: the finding is back');
      assert.equal(stranger.gateStatus, 'BLOCKED');
      assert.equal(stranger.checks.ignoreSuppressed, 0);
      assert.equal(stranger.checks.flywheelSoftened, 0);
      assert.equal(stranger.trust.softeningApplied, false);
      assert.ok(stranger.trust.counts[s.id] > 0, `untrusted: ${s.id} present and counted as not applied`);
      assert.match(stranger.trust.disclosure, /Repository-committed softening was not applied \(\d+ rules?\)/);
    });
  }

  it('control: a repository with no committed softening is identical trusted and untrusted, and says nothing extra', async () => {
    const root = repo();
    const owner = await scanOf(root);
    const stranger = await scanOf(root, { trust: 'untrusted' });
    assert.equal(owner.checks.blockingErrors, 1);
    assert.equal(stranger.checks.blockingErrors, 1);
    assert.equal(owner.trust.total, 0);
    assert.equal(stranger.trust.total, 0);
    assert.equal(stranger.trust.disclosure, null);
    assert.equal(owner.trust.disclosure, null);
  });

  it('a committed baseline grandfathers the finding when trusted and does not when untrusted', async () => {
    const root = repo();
    await scanOf(root, { captureBaseline: true });
    assert.ok(fs.existsSync(path.join(root, '.gatetest', 'baseline.json')), 'the baseline was committed');
    const owner = await scanOf(root);
    assert.equal(owner.checks.blockingErrors, 0);
    assert.equal(owner.checks.baselined, 1);
    assert.equal(owner.trust.counts.baseline, 1);
    const stranger = await scanOf(root, { trust: 'untrusted' });
    assert.equal(stranger.checks.blockingErrors, 1);
    assert.equal(stranger.checks.baselined, 0);
    assert.ok(stranger.trust.counts.baseline > 0);
  });

  it('an accepted risk stops the finding blocking when trusted and not when untrusted', async () => {
    const root = repo();
    const first = await scanOf(root);
    const id = first.findings[0].id;
    const overrides = [{ id, reason: 'known', by: 'owner', until: '2999-01-01', created: '2026-01-01' }];
    const owner = await scanOf(root, { acceptRiskOverrides: overrides });
    assert.equal(owner.checks.blockingErrors, 0);
    assert.equal(owner.trust.counts.acceptedRisks, 1);
    const stranger = await scanOf(root, { acceptRiskOverrides: overrides, trust: 'untrusted' });
    assert.equal(stranger.checks.blockingErrors, 1);
    assert.deepEqual(stranger.overrides, []);
    assert.equal(stranger.trust.counts.acceptedRisks, 1);
  });

  it('the environment alone makes a scan untrusted (the CI step switch)', async () => {
    const root = repo();
    commit(root, '.gatetestignore', 'security\n');
    const before = process.env.GATETEST_TRUST;
    process.env.GATETEST_TRUST = 'untrusted';
    try {
      const s = await scanOf(root);
      assert.equal(s.trust.mode, 'untrusted');
      assert.equal(s.checks.blockingErrors, 1);
    } finally {
      if (before === undefined) delete process.env.GATETEST_TRUST; else process.env.GATETEST_TRUST = before;
    }
    assert.equal((await scanOf(root)).trust.mode, 'trusted', 'control: the switch off, the same repository is trusted again');
  });

  it('the CLI default stays trusted: .gatetestignore still silences, and the output is unchanged', () => {
    const { spawnSync } = require('node:child_process');
    const root = repo();
    commit(root, '.gatetestignore', 'security\n');
    const run = (extraEnv) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), '--project', root, '--module', 'security', '--no-artifacts'], {
      env: { ...process.env, GATETEST_NO_TELEMETRY: '1', ...extraEnv }, encoding: 'utf8', timeout: 90000,
    });
    const owner = run({});
    assert.equal(owner.status, 0, 'trusted CLI: the owner\'s ignore file passes the gate');
    assert.doesNotMatch(owner.stdout + owner.stderr, /softening was not applied/);
    const stranger = run({ GATETEST_TRUST: 'untrusted' });
    assert.notEqual(stranger.status, 0, 'untrusted CLI: the same repository blocks');
    assert.match(stranger.stdout + stranger.stderr, /Repository-committed softening was not applied \(1 rule\)/);
  });

  it('the JSON report carries the record, trusted or not', async () => {
    const { buildJsonOutput } = require('../src/core/json-output');
    const root = repo();
    commit(root, '.gatetestignore', 'security\n');
    const ctx = { projectRoot: root, suite: null, module: 'security', files: null, exitCode: 1, reportPath: null };
    const out = buildJsonOutput(await scanOf(root, { trust: 'untrusted' }), ctx);
    assert.equal(out.trust.mode, 'untrusted');
    assert.equal(out.trust.total, 1);
    assert.equal(buildJsonOutput(await scanOf(root), ctx).trust.mode, 'trusted');
  });
});

describe('a hosted scan does not believe the repository, end to end', () => {
  async function hosted(files, suite = 'quick') {
    return engineRunner.runFullEngine({ fileContents: files, suite, workspaceParent: makeTempDir('gt-f93-host-') });
  }
  const base = [
    { path: 'package.json', content: '{"name":"f93","version":"1.0.0"}\n' },
    { path: 'src/a.js', content: EVAL_SOURCE },
  ];

  it('control: with no committed softening the hosted scan blocks on the eval', async () => {
    const res = await hosted(base);
    assert.ok(res.findings.some((f) => f.blocking === true), 'the finding is there');
  });

  it('a committed .gatetestignore and noisy memory.json change nothing about the hosted result', async () => {
    const plain = await hosted(base);
    const softened = await hosted([
      ...base,
      { path: '.gatetestignore', content: 'security\ncodeQuality\nsrc/**\n' },
      { path: '.gatetest/memory.json', content: JSON.stringify(NOISY_MEMORY) },
    ]);
    const ids = (r) => r.findings.map((f) => `${f.id}:${f.blocking}`).sort();
    assert.deepEqual(ids(softened), ids(plain), 'the same findings, blocking the same way');
    assert.equal(softened.engineMeta.gateStatus, plain.engineMeta.gateStatus);
  });

  it('the engine says a hosted run is untrusted by default and a proven owner can say otherwise', async () => {
    const root = repo();
    commit(root, '.gatetestignore', 'security\n');
    const hostedScan = await scanOf(root, { hosted: true });
    assert.equal(hostedScan.trust.mode, 'untrusted');
    assert.equal(hostedScan.checks.blockingErrors, 1);
    const proven = await scanOf(root, { hosted: true, trust: 'trusted' });
    assert.equal(proven.trust.mode, 'trusted');
    assert.equal(proven.checks.blockingErrors, 0);
  });
});

describe('the flaky-test ledger is committed memory too', () => {
  it('quarantine reads the ledger when trusted and says it did not when untrusted', () => {
    const root = repo();
    const off = flaky.ledgerGate(root, { GATETEST_TRUST: 'untrusted' });
    assert.equal(off.enabled, false);
    assert.match(off.reason, /repository-committed softening is not applied \(untrusted scan\)/);
    const on = flaky.ledgerGate(root, { GATETEST_TRUST: 'trusted' });
    assert.doesNotMatch(String(on.reason), /untrusted scan/, 'control: trusted never gets that reason');
  });
});

describe('the free public PR comment passes untrusted, pinned', () => {
  const SHA = 'b'.repeat(40);
  const finding = {
    id: 'secrets:key', module: 'secrets', rule: 'secrets/hardcoded-key', severity: 'error', confidence: 1,
    blocking: true, file: 'src/a.js', line: 10, message: 'hardcoded API key', inDiff: true, inChangedFile: true,
  };
  function scan(findings, engineMeta = {}) {
    return {
      status: 'complete', totalIssues: findings.length, duration: 10, engine: 'cli', changedFiles: 1,
      modules: [{ name: 'secrets', status: findings.length ? 'failed' : 'passed', checks: 2, issues: findings.length, details: [] }],
      findings, findingSummary: { duplicatesCollapsed: 0, hiddenLowConfidence: 0 },
      engineMeta: { gateStatus: findings.length ? 'BLOCKED' : 'PASSED', deferred: [], budget: null, ...engineMeta },
    };
  }
  const plan = (s) => callback.planPublicPrComment('alice/webapp', SHA, s, 'https://gatetest.io/scan/status', 'advisory');

  it('pins the trust the public comment scans under', () => {
    assert.equal(publicComment.PUBLIC_COMMENT_TRUST, 'untrusted');
  });

  it('hosted plan: untrusted run with N ignored rules says "not applied (N rules)"', () => {
    const t = trust.buildTrustRecord(trust.resolveTrust({ hosted: true }, {}), { ignore: 2 });
    const p = plan(scan([finding], { trust: t }));
    assert.equal(p.action, 'post');
    assert.match(p.body, /Repository-committed softening was not applied \(2 rules\)/);
  });

  it('hosted plan: a scan that does not report its trust carries the standing note, never silence', () => {
    const p = plan(scan([finding]));
    assert.ok(p.body.includes(publicComment.HOSTED_STANDING_NOTE));
  });

  it('control: an untrusted run with nothing committed adds no disclosure line', () => {
    const t = trust.buildTrustRecord(trust.resolveTrust({ hosted: true }, {}), {});
    const p = plan(scan([finding], { trust: t }));
    assert.doesNotMatch(p.body, /softening/i);
    assert.ok(!p.body.includes(publicComment.HOSTED_STANDING_NOTE));
  });

  it('hosted plan: a TRUSTED run whose softening hid findings is never quiet, and says Not checked', () => {
    const t = trust.buildTrustRecord(trust.resolveTrust({ trust: 'trusted' }, {}), { ignore: 3 });
    const clean = plan(scan([], { trust: t }));
    assert.equal(clean.action, 'post', 'not silent: "clean" is not known');
    assert.match(clean.body, /Not checked: repository-committed softening was applied to 3 findings/);
    assert.doesNotMatch(clean.body, /no new findings in this change/, 'never the green line');
    assert.match(clean.body, /GATETEST_TRUST=untrusted/);
  });

  it('control: a trusted run with no softening applied and no findings stays quiet', () => {
    const t = trust.buildTrustRecord(trust.resolveTrust({ trust: 'trusted' }, {}), {});
    assert.equal(plan(scan([], { trust: t })).action, 'quiet');
    assert.equal(plan(scan([])).action, 'quiet', 'control: no record at all, a hosted clean PR is still quiet');
  });

  describe('the Action path reads the report the same way', () => {
    const report = (findings, summaryTrust) => ({
      gatetest: { gateStatus: findings.length ? 'BLOCKED' : 'PASSED' },
      summary: {
        enforcing: true, deferred: [], budgetLimited: false, budget: null,
        modules: { total: 1, passed: findings.length ? 0 : 1, failed: findings.length ? 1 : 0, skipped: 0 },
        checks: { errors: findings.length, warnings: 0, blockingErrors: findings.length },
        ...(summaryTrust ? { trust: summaryTrust } : {}),
      },
      provenance: { scope: { diffOnly: true } },
      findings,
      results: [],
    });
    const build = (r) => action.buildPublicSummary(r, { env: {}, owner: 'alice', repo: 'webapp' });

    it('a clean report from a trusted run that applied softening is posted as not checked, not quiet', () => {
      const t = trust.buildTrustRecord(trust.resolveTrust({}, {}), { ignore: 1, noise: 2 });
      const out = build(report([], t));
      assert.equal(out.action, 'post');
      assert.match(out.body, /Not checked: repository-committed softening was applied to 3 findings/);
      assert.doesNotMatch(out.body, /no new findings in this change/);
    });

    it('control: the same clean report with no softening applied is quiet', () => {
      const t = trust.buildTrustRecord(trust.resolveTrust({}, {}), {});
      assert.equal(build(report([], t)).action, 'quiet');
    });

    it('an untrusted run discloses what it did not apply under the findings', () => {
      const t = trust.buildTrustRecord(trust.resolveTrust({ trust: 'untrusted' }, {}), { ignore: 4 });
      const out = build(report([finding], t));
      assert.equal(out.action, 'post');
      assert.match(out.body, /Repository-committed softening was not applied \(4 rules\)/);
    });

    it('a report that does not say is not checked, never read as untrusted', () => {
      const out = build(report([finding], null));
      assert.match(out.body, /Not checked: this report does not say whether repository-committed softening was applied/);
    });
  });
});
