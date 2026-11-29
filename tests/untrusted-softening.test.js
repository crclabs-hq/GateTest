'use strict';
// The fixture's positive control is a real blocking finding from a rule with no judged evidence yet. Since the
// grace ended (2026-11-29) such a rule is advisory, so this file pins standing OFF (=0) to keep the blocking path.
process.env.GATETEST_ENFORCE_STANDING = '0';

/**
 * GT-F.93: committed softening is not evidence for a stranger.
 *
 * A repository can commit inputs that lower its own findings or grade: a
 * `.gatetestignore`, an `ignore` list in `.gatetest.json`, a baseline, an
 * accepted-risk list, a `.gatetest/memory.json` the noise model reads as "the
 * team keeps dismissing this module". For the owner's own CLI or CI run that is
 * the false-positive control (trusted, today's behaviour). On the free public
 * PR comment and any public grade or page about someone else's repository it
 * is the author grading their own homework (untrusted: ignored, and the report
 * says how much was not applied). A paid hosted scan of the customer's own
 * repository goes to the payer only, so it stays trusted.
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

  it('is untrusted when the caller or the environment says so', () => {
    assert.equal(trust.resolveTrust({ trust: 'untrusted' }, {}).mode, 'untrusted');
    assert.equal(trust.resolveTrust({}, { GATETEST_TRUST: 'untrusted' }).mode, 'untrusted');
  });

  it('a hosted scan with no explicit trust stays trusted: hosted has no effect on trust', () => {
    assert.equal(trust.resolveTrust({ hosted: true }, {}).mode, 'trusted');
    assert.equal(trust.resolveTrust({ hosted: true, trust: 'trusted' }, {}).mode, 'trusted');
    assert.equal(trust.resolveTrust({ hosted: true, trust: 'untrusted' }, {}).mode, 'untrusted', 'control: an explicit ask still lowers it');
  });

  it('the environment only lowers trust, never raises it', () => {
    assert.equal(trust.resolveTrust({ trust: 'untrusted' }, { GATETEST_TRUST: 'trusted' }).mode, 'untrusted');
    assert.equal(trust.resolveTrust({ trust: 'trusted' }, { GATETEST_TRUST: 'untrusted' }).mode, 'untrusted');
  });

  it('a runWithTrust scope is read by scopedTrust, and only inside it', async () => {
    assert.equal(trust.scopedTrust(), undefined);
    const inside = await trust.runWithTrust('untrusted', async () => { await Promise.resolve(); return trust.scopedTrust(); });
    assert.equal(inside, 'untrusted', 'survives an await');
    assert.equal(trust.scopedTrust(), undefined, 'control: gone outside');
  });

  it('fails closed on a value that is neither word', () => {
    assert.equal(trust.resolveTrust({ trust: 'trustd' }, {}).mode, 'untrusted');
    assert.equal(trust.resolveTrust({}, { GATETEST_TRUST: 'untrustd' }).mode, 'untrusted');
    assert.equal(trust.resolveTrust({ trust: true }, {}).mode, 'untrusted');
  });

  it('lists every committed input once, and the disclosure is silent only when there is nothing to say', () => {
    assert.deepEqual(trust.COMMITTED_SOFTENING.map((s) => s.id), [
      'ignore', 'baseline', 'acceptedRisks', 'noise', 'flaky',
      // AUDIT-1 review: inline suppression comments in the scanned source.
      'customModule', 'inlineMarker',
      // AUDIT-1 A: the committed .gatetest.json values that soften a gate (trust-context.js CONFIG_SOFTENING).
      'configModules', 'configReportOnly', 'configThresholds', 'configSuites',
      'configIncremental', 'configLimits', 'configPaths', 'configCi', 'configGate', 'configPolicy',
    ]);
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

describe('a hosted scan: trusted for its owner, untrusted when asked, end to end', () => {
  async function hosted(files, extra = {}) {
    return engineRunner.runFullEngine({ fileContents: files, suite: 'quick', workspaceParent: makeTempDir('gt-f93-host-'), ...extra });
  }
  const base = [
    { path: 'package.json', content: '{"name":"f93","version":"1.0.0"}\n' },
    { path: 'src/a.js', content: EVAL_SOURCE },
  ];
  const softened = [
    ...base,
    { path: '.gatetestignore', content: 'src/**\n' },
    { path: '.gatetest/memory.json', content: JSON.stringify(NOISY_MEMORY) },
  ];
  const blocking = (r) => r.findings.filter((f) => f.blocking === true).length;

  it('control: with no committed softening the hosted scan blocks on the eval', async () => {
    assert.ok(blocking(await hosted(base)) > 0);
  });

  it('with no explicit trust the owner\'s committed softening applies, and the result says so', async () => {
    const res = await hosted(softened);
    assert.equal(blocking(res), 0, 'the payer\'s own ignore file is honoured');
    assert.equal(res.engineMeta.trust.mode, 'trusted');
    assert.equal(res.engineMeta.trust.softeningApplied, true);
  });

  it('trust: untrusted brings the finding back and carries the count in engineMeta', async () => {
    const res = await hosted(softened, { trust: 'untrusted' });
    assert.ok(blocking(res) > 0);
    assert.equal(res.engineMeta.trust.mode, 'untrusted');
    assert.ok(res.engineMeta.trust.total > 0);
    assert.match(res.engineMeta.trust.disclosure, /was not applied/);
  });

  it('the scope the worker sets is what the runner passes down, and an explicit option still wins', async () => {
    const scoped = await trust.runWithTrust('untrusted', () => hosted(softened));
    assert.equal(scoped.engineMeta.trust.mode, 'untrusted');
    assert.ok(blocking(scoped) > 0);
    const explicit = await trust.runWithTrust('untrusted', () => hosted(softened, { trust: 'trusted' }));
    assert.equal(explicit.engineMeta.trust.mode, 'trusted');
  });
});

describe('one scan, two views: the owner\'s gate stays trusted, the public comment does not trust the softening', () => {
  const SHA = 'c'.repeat(40);
  const base = [
    { path: 'package.json', content: '{"name":"f93","version":"1.0.0"}\n' },
    { path: 'src/a.js', content: EVAL_SOURCE },
  ];
  const withIgnore = [...base, { path: '.gatetestignore', content: 'src/**\n' }];
  let scans = 0;
  /** What scan-executor hands the callback for a real engine run: findings attributed to the change (it spreads every finding it is given). */
  const runScanOf = (files) => async () => {
    scans += 1;
    const res = await engineRunner.runFullEngine({ fileContents: files, suite: 'full', workspaceParent: makeTempDir('gt-f93-w-') });
    const attributed = res.findings.map((f) => ({ ...f, inDiff: f.file === 'src/a.js', inChangedFile: f.file === 'src/a.js' }));
    return { ...res, status: 'complete', findings: attributed, changedFiles: 1 };
  };
  async function tick(visibility, files) {
    const seen = [];
    const done = [];
    const qs = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ({ id: 1, event_id: 'e', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/f', pull_request_number: 7, host: 'github', attempts: 1, metadata: { repoVisibility: visibility } }),
      markDone: async (_id, result) => { done.push(result); return { updated: true, stale: false }; },
      markFailed: async () => ({ updated: true, stale: false }),
    };
    await require('../website/app/lib/scan-worker.js').runWorkerTick({ sql: () => [], queueStore: qs, runScan: runScanOf(files), sendCallback: async (a) => { seen.push(a); } });
    return { callback: seen[0], stored: done[0] };
  }
  const plan = (a) => callback.planPublicPrComment('alice/webapp', SHA, a.scanResult, 'https://gatetest.io/scan/status', 'advisory');
  const verdictOf = (a) => callback.toCommitState
    ? { findings: a.scanResult.findings.map((f) => `${f.id}:${f.blocking}`).sort(), gate: a.scanResult.engineMeta.gateStatus, totalIssues: a.scanResult.totalIssues }
    : null;

  it('public repo whose .gatetestignore hides a finding: the owner\'s verdict equals the trusted run, the public comment lists the finding and says so', async () => {
    const before = scans;
    const pub = (await tick('public', withIgnore)).callback;
    const owner = (await tick('private', withIgnore)).callback;
    assert.equal(scans - before, 2, 'one scan per job, no second run');
    assert.equal(pub.scanResult.engineMeta.trust.mode, 'trusted', 'the scan is the owner\'s: trusted');
    assert.equal(pub.scanResult.findings.filter((f) => f.blocking === true).length, 0, 'the owner\'s own ignore file still hides it from the gate');
    assert.deepEqual(verdictOf(pub), verdictOf(owner), 'status and verdict are identical for the public and the private job');
    assert.ok(!pub.scanResult.findings.some((f) => f.carriedSuppressed), 'nothing carried is left among the gate\'s findings');
    const p = plan(pub);
    assert.equal(p.action, 'post');
    assert.match(p.body, /src\/a\.js/, 'the hidden finding is listed');
    assert.match(p.body, /Repository-committed softening was not applied to this comment: it hid \d+ findings? from the scan/);
  });

  it('the stored result is the owner\'s: the same findings with or without the carriage', async () => {
    const pub = await tick('public', withIgnore);
    const owner = await tick('private', withIgnore);
    assert.deepEqual(pub.stored.findings.map((f) => f.id).sort(), owner.stored.findings.map((f) => f.id).sort());
  });

  it('control: a repository with no softening reads the same in both views', async () => {
    const pub = (await tick('public', base)).callback;
    const owner = (await tick('private', base)).callback;
    assert.deepEqual(verdictOf(pub), verdictOf(owner));
    assert.deepEqual(pub.scanResult.engineMeta.trust.suppressed, []);
    assert.equal(pub.scanResult.engineMeta.trust.total, 0);
    const p = plan(pub);
    assert.equal(p.action, 'post');
    assert.doesNotMatch(p.body, /softening/i, 'nothing hidden, nothing to disclose');
    assert.match(p.body, /src\/a\.js/);
  });

  it('a private job gets no carriage and its stored result keeps the counts but not the records', async () => {
    const owner = await tick('private', withIgnore);
    assert.ok(!owner.callback.scanResult.findings.some((f) => f.carriedSuppressed || f.hiddenBySoftening));
    for (const r of [owner.callback.scanResult, owner.stored]) {
      assert.equal(r.engineMeta.trust.suppressed, null, 'records dropped, not an empty list');
      assert.ok(r.engineMeta.trust.counts.ignore > 0, 'the counts stay');
      assert.ok(r.engineMeta.trust.suppressedTotal > 0);
    }
  });

  it('control: a public job stores the records its comment lists', async () => {
    const pub = await tick('public', withIgnore);
    assert.ok(Array.isArray(pub.stored.engineMeta.trust.suppressed));
    assert.ok(pub.stored.engineMeta.trust.suppressed.length > 0);
  });

  it('stripSuppressed leaves a result with no list alone', () => {
    const r = { engineMeta: { trust: { suppressed: [] } } };
    assert.equal(trust.stripSuppressed(r), r);
    assert.equal(trust.stripSuppressed({ engineMeta: {} }).engineMeta.trust, undefined);
  });
});

describe('the suppressed record: reused from the runner\'s marks, capped, carrying no extra content', () => {
  const registry = require('../src/core/finding-registry');
  const check = (i, over = {}) => ({
    name: `rule-${i}:src/f${i}.js:${i}`, passed: false, severity: 'error', confidence: 0.9, file: `src/f${i}.js`, line: i,
    message: 'x'.repeat(1000), evidence: 'const secret = "AKIA..."', suggestion: 'rotate it', suppressed: true, suppressReason: 'gatetestignore', ...over,
  });

  it('the engine records what .gatetestignore hid, with its module, rule, file, line and severity', async () => {
    const root = repo();
    commit(root, '.gatetestignore', 'security\n');
    const s = await scanOf(root);
    assert.equal(s.trust.suppressed.length, 1);
    const e = s.trust.suppressed[0];
    assert.equal(e.module, 'security');
    assert.equal(e.reason, 'ignore');
    assert.equal(e.severity, 'error');
    assert.equal(e.file, 'src/a.js');
    assert.equal(e.line, 2);
    assert.ok(e.rule);
    assert.equal(s.trust.suppressedTotal, 1);
    assert.equal(s.trust.suppressedTruncated, false);
  });

  it('a baselined finding is recorded with reason baseline; control: an untrusted run hid nothing, so it records nothing', async () => {
    const root = repo();
    await scanOf(root, { captureBaseline: true });
    assert.equal((await scanOf(root)).trust.suppressed[0].reason, 'baseline');
    const stranger = await scanOf(root, { trust: 'untrusted' });
    assert.deepEqual(stranger.trust.suppressed, []);
    assert.equal(stranger.trust.suppressedTotal, 0);
  });

  it('control: a repository with no softening records an empty list', async () => {
    const s = await scanOf(repo());
    assert.deepEqual(s.trust.suppressed, []);
  });

  it('is capped, says it was, and carries only the finding fields (no evidence, suggestion or ignore line), with a clipped message', () => {
    const results = [{ module: 'security', checks: Array.from({ length: 250 }, (_, i) => check(i + 1)) }];
    const out = registry.suppressedFindings(results, { cap: 200 });
    assert.equal(out.entries.length, 200);
    assert.equal(out.total, 250);
    assert.equal(out.truncated, true);
    const e = out.entries[0];
    for (const dropped of ['evidence', 'suggestion', 'ignoreLine', 'pages']) assert.ok(!(dropped in e), `no ${dropped}`);
    assert.ok(e.message.length <= registry.SUPPRESSED_MESSAGE_MAX);
    assert.deepEqual(Object.keys(e).sort(), ['blocking', 'class', 'confidence', 'duplicateOf', 'file', 'id', 'line', 'message', 'module', 'overriddenBy', 'reason', 'rule', 'severity', 'verdictSource', 'wouldBlock'].sort());
  });

  it('control: checks that are not committed-softening suppressions are not in it', () => {
    const results = [{ module: 'security', checks: [
      check(1, { suppressed: false }), check(2, { passed: true }), check(3, { suppressReason: 'something-else' }), check(4),
    ] }];
    const out = registry.suppressedFindings(results);
    assert.equal(out.entries.length, 1);
    assert.equal(out.entries[0].line, 4);
    assert.equal(out.truncated, false);
  });

  it('the trust record always carries the three fields: empty when untrusted or nothing hid, null when a trusted list was not built', () => {
    const none = trust.buildTrustRecord(trust.resolveTrust({}, {}), {}, { entries: [], total: 0, truncated: false });
    assert.deepEqual([none.suppressed, none.suppressedTotal, none.suppressedTruncated], [[], 0, false]);
    const stranger = trust.buildTrustRecord(trust.resolveTrust({ trust: 'untrusted' }, {}), { ignore: 2 });
    assert.deepEqual([stranger.suppressed, stranger.suppressedTotal], [[], 0]);
    const failed = trust.buildTrustRecord(trust.resolveTrust({}, {}), { ignore: 2 });
    assert.equal(failed.suppressed, null, 'a list that was not built is not an empty one');
  });

  it('a failed suppressed list is "not checked", never an empty list that reads clean; a genuine empty list is quiet', async () => {
    const realFn = registry.suppressedFindings;
    const root = repo();
    commit(root, '.gatetestignore', 'security\n');
    registry.suppressedFindings = () => { throw new Error('boom'); };
    const errors = console.error;
    console.error = () => {};
    let broke;
    try { broke = await scanOf(root); } finally { registry.suppressedFindings = realFn; console.error = errors; }
    assert.ok(broke.trust.counts.ignore > 0, 'the ignore file did hide a finding');
    assert.equal(broke.trust.suppressed, null);
    assert.equal(broke.checks.blockingErrors, 0, 'the owner\'s verdict does not depend on the list');

    const scanResult = (t) => ({
      status: 'complete', totalIssues: 0, duration: 1, engine: 'cli', changedFiles: 1, findings: [], findingSummary: { duplicatesCollapsed: 0, hiddenLowConfidence: 0 },
      modules: [{ name: 'security', status: 'passed', checks: 1, issues: 0, details: [] }],
      engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null, trust: t },
    });
    const planOf = (t) => callback.planPublicPrComment('alice/webapp', 'd'.repeat(40), scanResult(t), 'https://gatetest.io/s', 'advisory');
    const loud = planOf(broke.trust);
    assert.equal(loud.action, 'post');
    assert.match(loud.body, /Not checked: Repository-committed softening was not applied to this comment/);
    assert.doesNotMatch(loud.body, /listed above/);
    const clean = await scanOf(repo());
    assert.equal(clean.trust.counts.ignore, 0);
    assert.deepEqual(clean.trust.suppressed, []);
    assert.equal(planOf(clean.trust).action, 'quiet', 'control: nothing hid, nothing failed, quiet');

    const report = (t) => ({
      gatetest: { gateStatus: 'PASSED' },
      summary: { enforcing: true, deferred: [], budgetLimited: false, budget: null, modules: { total: 1, passed: 1, failed: 0, skipped: 0 }, checks: { errors: 0, warnings: 0, blockingErrors: 0 }, trust: t },
      provenance: { scope: { diffOnly: true } }, findings: [], results: [],
    });
    const act = (t) => action.buildPublicSummary(report(t), { env: {}, owner: 'alice', repo: 'webapp' });
    assert.equal(act(broke.trust).action, 'post');
    assert.equal(act(clean.trust).action, 'quiet');
  });

  it('splitCarried moves flagged records out of findings into the trust record, and leaves a result with none alone', () => {
    const ranked = { id: 'a:1', blocking: true };
    const carried = trust.carryAsFindings({ suppressed: [{ id: 'sec:x', blocking: true, file: 'src/a.js', line: 2 }] });
    assert.equal(carried[0].blocking, false, 'never blocking while carried');
    const result = { findings: [ranked, { ...carried[0], inDiff: true }], engineMeta: { trust: { mode: 'trusted' } } };
    const out = trust.splitCarried(result);
    assert.deepEqual(out.findings, [ranked]);
    assert.deepEqual(out.engineMeta.trust.suppressed, [{ id: 'sec:x', blocking: true, file: 'src/a.js', line: 2, inDiff: true }]);
    const plain = { findings: [ranked], engineMeta: {} };
    assert.equal(trust.splitCarried(plain), plain, 'control: nothing carried, nothing changed');
    const orphan = trust.splitCarried({ findings: [ranked, carried[0]], engineMeta: {} });
    assert.deepEqual(orphan.findings, [ranked], 'with no record to hold them they are dropped, never left as findings');
  });
});

describe('the executor\'s change attribution reaches carried records (pinned: scan-executor.ts is not edited here)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'scan-executor.ts'), 'utf8');
  const m = src.match(/const attribute = \(f: RankedFinding\) => \{[\s\S]*?\n  \};/);
  const { changedLines, lineInChange } = require('../website/app/lib/changed-lines.js');

  it('applies attribute() to every finding of the result', () => {
    assert.ok(m, 'the attribute arrow function is where this test expects it');
    assert.match(src, /findings: findings \? findings\.map\(attribute\) : findings/);
  });

  it('attribute() spreads the finding: a carried record keeps its flag and gets a boolean inDiff', () => {
    const vm = require('node:vm');
    const body = m[0].replace('(f: RankedFinding)', '(f)');
    const make = vm.runInNewContext(`(function (changedFiles, lineInChange) { ${body}\n return attribute; })`);
    const changed = new Map([['src/a.js', changedLines('a\nb\n', 'a\nB\n')]]);
    const attribute = make(changed, lineInChange);
    const carried = { id: 'security:eval', file: 'src/a.js', line: 2, carriedSuppressed: true, blockingIfListed: true, blocking: false };
    const out = attribute(carried);
    assert.equal(out.carriedSuppressed, true, 'the flag survives attribution');
    assert.equal(out.blockingIfListed, true);
    assert.equal(out.inDiff, true);
    assert.equal(attribute({ ...carried, line: 1 }).inDiff, false, 'control: an untouched line is false, still a boolean');
    assert.equal(attribute({ ...carried, file: 'src/other.js' }).inChangedFile, false);
    const none = make(null, lineInChange);
    assert.equal(none(carried), carried, 'control: with no base the finding passes through untouched (the plan then says not separated)');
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
    const t = trust.buildTrustRecord(trust.resolveTrust({ trust: 'untrusted' }, {}), { ignore: 2 });
    const p = plan(scan([finding], { trust: t }));
    assert.equal(p.action, 'post');
    assert.match(p.body, /Repository-committed softening was not applied \(2 rules\)/);
  });

  it('hosted plan: a scan that does not report its trust says Not checked, never silence', () => {
    const p = plan(scan([finding]));
    assert.match(p.body, /Not checked: this report does not say whether repository-committed softening was applied/);
  });

  it('control: an untrusted run with nothing committed adds no disclosure line', () => {
    const t = trust.buildTrustRecord(trust.resolveTrust({ trust: 'untrusted' }, {}), {});
    const p = plan(scan([finding], { trust: t }));
    assert.doesNotMatch(p.body, /softening/i);
  });

  const hidden = (over = {}) => ({
    id: 'security:eval', module: 'security', rule: 'eval', severity: 'error', confidence: 1, blocking: true,
    file: 'src/b.js', line: 4, message: 'eval of input', reason: 'ignore', inDiff: true, inChangedFile: true, ...over,
  });
  const trustedRecord = (counts, suppressed, extra = {}) => ({
    ...trust.buildTrustRecord(trust.resolveTrust({ trust: 'trusted' }, {}), counts, { entries: suppressed, total: suppressed.length, truncated: false }),
    ...extra,
  });

  it('hosted plan: a finding the repository hid, in this change, is listed beside the others, with the disclosure', () => {
    const p = plan(scan([finding], { trust: trustedRecord({ ignore: 1 }, [hidden()]) }));
    assert.equal(p.action, 'post');
    assert.equal(p.findings.length, 2);
    assert.match(p.body, /2 new findings in this change/);
    assert.match(p.body, /eval of input/);
    assert.match(p.body, /Repository-committed softening was not applied to this comment: it hid 1 finding from the scan/);
  });

  it('hosted plan: a hidden finding in a clean PR is the comment (not quiet), and never the green line', () => {
    const p = plan(scan([], { trust: trustedRecord({ ignore: 1 }, [hidden()]) }));
    assert.equal(p.action, 'post');
    assert.match(p.body, /1 new finding in this change/);
    assert.doesNotMatch(p.body, /no new findings in this change/);
  });

  it('control: a hidden finding on a line this change did not touch is not listed, and a clean PR stays quiet', () => {
    const p = plan(scan([], { trust: trustedRecord({ ignore: 1 }, [hidden({ inDiff: false, inChangedFile: false })]) }));
    assert.equal(p.action, 'quiet');
    const noted = plan(scan([finding], { trust: trustedRecord({ ignore: 1 }, [hidden({ inDiff: false })]) }));
    assert.equal(noted.findings.length, 1, 'only the in-diff finding is listed');
    assert.match(noted.body, /it hid 1 finding from the scan/, 'the disclosure still says what the softening did');
  });

  it('control: a hidden finding the executor could not attribute is listed under "not separated", never claimed as new', () => {
    const p = plan(scan([], { trust: trustedRecord({ ignore: 1 }, [hidden({ inDiff: undefined })]) }));
    assert.equal(p.attributed, false);
    assert.match(p.body, /not separated into new and old/);
    assert.doesNotMatch(p.body, /new finding in this change/);
  });

  it('hosted plan: a capped list is "not checked", and a clean PR is not quiet', () => {
    const t = trustedRecord({ ignore: 300 }, [hidden({ inDiff: false })], { suppressedTruncated: true, suppressedTotal: 300 });
    const p = plan(scan([], { trust: t }));
    assert.equal(p.action, 'post');
    assert.match(p.body, /Not checked: only the first 1 of 300 are considered/);
    assert.doesNotMatch(p.body, /no new findings in this change/);
  });

  it('hosted plan: a trusted record from before the list existed is "not checked", never quiet', () => {
    const old = trust.buildTrustRecord(trust.resolveTrust({ trust: 'trusted' }, {}), { ignore: 3 });
    delete old.suppressed;
    const p = plan(scan([], { trust: old }));
    assert.equal(p.action, 'post');
    assert.match(p.body, /Not checked: Repository-committed softening was not applied to this comment: it hid 3 findings/);
    assert.match(p.body, /GATETEST_TRUST=untrusted/);
  });

  it('hosted plan: noise-softened and accepted-risk findings are listed as they are, and the comment says it lowered them', () => {
    const t = trustedRecord({ noise: 2, acceptedRisks: 1 }, []);
    const p = plan(scan([finding], { trust: t }));
    assert.match(p.body, /it lowered 3 findings more \(those are listed, not hidden\)/);
  });

  it('control: a trusted run with no softening applied and no findings stays quiet', () => {
    const t = trust.buildTrustRecord(trust.resolveTrust({ trust: 'trusted' }, {}), {});
    assert.equal(plan(scan([], { trust: t })).action, 'quiet');
    assert.equal(plan(scan([])).action, 'quiet', 'control: no record at all, a clean PR is still quiet (nothing is hidden)');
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

    const rep = (findings, t, scope = { diffOnly: true }) => ({ ...report(findings, t), provenance: { scope } });

    it('a finding the repository hid is listed from the same run\'s report, with the disclosure; the report\'s own findings are untouched', () => {
      const t = trustedRecord({ ignore: 1 }, [hidden()]);
      const r = rep([], t);
      const out = build(r);
      assert.equal(out.action, 'post');
      assert.match(out.body, /eval of input/);
      assert.match(out.body, /Repository-committed softening was not applied to this comment: it hid 1 finding from the scan/);
      assert.doesNotMatch(out.body, /no new findings in this change/);
      assert.deepEqual(r.findings, [], 'the owner\'s gate view is not rewritten');
    });

    it('control: the same run with nothing hidden is quiet', () => {
      assert.equal(build(rep([], trustedRecord({}, []))).action, 'quiet');
    });

    it('a baseline-only scope places nothing: hidden findings are counted, not listed', () => {
      const out = build(rep([finding], trustedRecord({ baseline: 5 }, [hidden({ reason: 'baseline' })]), { baseline: { fingerprints: 5 } }));
      assert.doesNotMatch(out.body, /eval of input/);
      assert.match(out.body, /This run cannot place them in this change, so they are not listed/);
    });

    it('a capped list or a record from before the list is not checked, and a clean run is not quiet', () => {
      const capped = build(rep([], trustedRecord({ ignore: 300 }, [hidden()], { suppressedTruncated: true, suppressedTotal: 300 })));
      assert.match(capped.body, /Not checked: only the first 1 of 300 are considered/);
      const old = trust.buildTrustRecord(trust.resolveTrust({}, {}), { ignore: 2 });
      delete old.suppressed;
      const oldOut = build(rep([], old));
      assert.equal(oldOut.action, 'post');
      assert.match(oldOut.body, /Not checked: Repository-committed softening was not applied to this comment/);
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
