'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { GateTestConfig } = require('../src/core/config');
const { GateTestRunner } = require('../src/core/runner');
const { JsonReporter } = require('../src/reporters/json-reporter');
const { buildProvenance, signProvenance, packClaimDigests, verifyReport, REPORT_CLAIM_FIELDS } = require('../src/core/report-provenance');
const { ESTATE_FRESHNESS_MAX_AGE_MS, SUBMIT_FAILURE_EXIT_CODE, MAX_REPORT_BYTES, normalizeRepo, verifyEstateReportSubmission, evaluateEstateFreshness, formatSubmitFailure } = require('../src/core/estate-daily-intake');

const NOW_ISO = '2026-12-04T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO); const HOUR_MS = 60 * 60 * 1000;
const TEST_KEY = 'estate-signing-key-unit-test-2026-01';
const REPO_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const ENGINE_SHA = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

async function generateRealReport({ suite = 'full', repoCommit = REPO_SHA, engineCommit = ENGINE_SHA, emptyDir = false, reportOnly = false, blockingFinding = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f240-real-'));
  const [savedKey, savedCommit] = [process.env.GATETEST_REPORT_SIGNING_KEY, process.env.GATETEST_BUILD_COMMIT];
  process.env.GATETEST_REPORT_SIGNING_KEY = TEST_KEY;
  if (engineCommit) process.env.GATETEST_BUILD_COMMIT = engineCommit; else delete process.env.GATETEST_BUILD_COMMIT;
  try {
    if (!emptyDir) { fs.mkdirSync(path.join(dir, 'src'), { recursive: true }); fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const ok = true;\n'); }
    if (repoCommit) {
      fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', 'main'), `${repoCommit}\n`);
    }
    const config = new GateTestConfig(dir), runner = new GateTestRunner(config, { suite, reportOnly });
    new JsonReporter(runner, config);
    runner.register('secrets', { async run(r) { if (blockingFinding) r.addCheck('secrets:src/app.js', false, { severity: 'error', file: 'src/app.js', line: 1, message: 'Hardcoded secret' }); else r.addCheck('secrets:clean', true); } });
    await runner.run(['secrets']);
    return JSON.parse(fs.readFileSync(path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json'), 'utf8'));
  } finally {
    if (savedKey === undefined) delete process.env.GATETEST_REPORT_SIGNING_KEY; else process.env.GATETEST_REPORT_SIGNING_KEY = savedKey;
    if (savedCommit === undefined) delete process.env.GATETEST_BUILD_COMMIT; else process.env.GATETEST_BUILD_COMMIT = savedCommit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeSignedReport({ timestamp = new Date(NOW_MS - 300_000).toISOString(), suite = 'full', repoCommit = REPO_SHA, summaryPatch = {}, provPatch = {}, withClaims = true, key = TEST_KEY } = {}) {
  const results = [{ module: 'security', status: 'passed', checks: [] }];
  const summary = { suite, timestamp, gateStatus: 'PASSED', results, deferred: [], notChecked: [], skippedNotChecked: [], notCheckedModules: [], reportOnly: false, nothingChecked: false, budgetLimited: false, interrupted: null, diffOnly: false, coverage: null, git: { commit: repoCommit }, ...summaryPatch };
  const provenance = Object.assign(buildProvenance(summary, { env: { GATETEST_BUILD_COMMIT: ENGINE_SHA } }), provPatch);
  const report = {
    schemaVersion: 1, gatetest: { version: provenance.engine.version, timestamp: provenance.timestamp, gateStatus: provenance.gateStatus },
    summary: { duration: 10, modules: { total: 1, passed: 1, failed: 0, skipped: 0, notLoaded: 0 }, checks: { total: 1, passed: 1, failed: 0, blockingErrors: 0 }, blockingFolds: [], modelVerdictsBlock: false, nothingChecked: Boolean(summary.nothingChecked), deferred: summary.deferred, budgetLimited: Boolean(summary.budgetLimited), budget: { seconds: null, intended: 1, ran: 1, deferredCount: 0, deferred: [] }, interrupted: summary.interrupted, config: { ignoredKeys: [] }, rootCause: null, standing: null, enforcing: summary.reportOnly !== true, reportOnlyUntil: null, flake: null, ignoreWarnings: [], ignoreNotJudged: [], ignoreFile: null, trust: null, notChecked: summary.notChecked, skippedNotChecked: summary.skippedNotChecked, fileSizeLimit: null, ...(summaryPatch.reportSummary || {}) },
    results, failures: [], findings: [], findingSummary: { total: 0, blocking: 0 }, overrides: [], flaky: [], deprecated: [],
  };
  if (withClaims) provenance.artifacts = { reportClaims: packClaimDigests(report, REPORT_CLAIM_FIELDS) };
  report.provenance = provenance;
  report.signature = key ? signProvenance(provenance, key) : { algorithm: null, keyId: null, signature: null, unsigned: 'no key' };
  return report;
}

const submit = (report, extra = {}) => verifyEstateReportSubmission({ repo: 'ccantynz/tallrig', tokenRepo: 'ccantynz/tallrig', report, signingKey: TEST_KEY, now: NOW_MS, ...extra });

describe('GT-F.240 Daily Estate Intake — all 6 audit controls', () => {
  it('F1: accepts REAL signed JsonReporter --suite full (PASSED & BLOCKED); rejects quick/module/forged top-level suite', async () => {
    const passed = await generateRealReport({ suite: 'full' });
    assert.equal(passed.suite, undefined);
    assert.ok(passed.provenance.artifacts && passed.provenance.artifacts.reportClaims);
    assert.equal(verifyReport(passed, TEST_KEY).ok, true);
    const ok = submit(passed, { commitSha: REPO_SHA, now: Date.parse(passed.provenance.timestamp) + 1000 });
    assert.deepEqual([ok.ok, ok.accepted, ok.statusCode, ok.record.repo, ok.record.commitSha, ok.record.suite, ok.record.gateStatus], [true, true, 200, 'ccantynz/tallrig', REPO_SHA, 'full', 'PASSED']);
    assert.match(ok.record.digest, /^[a-f0-9]{64}$/);
    const blocked = await generateRealReport({ suite: 'full', blockingFinding: true });
    const blk = submit(blocked, { now: Date.parse(blocked.provenance.timestamp) + 1000 });
    assert.deepEqual([blk.accepted, blk.record.gateStatus, blk.record.findingsCount, blk.record.blockingCount], [true, 'BLOCKED', 1, 1]);
    for (const suite of ['quick', 'standard', null]) {
      const rep = await generateRealReport({ suite });
      const res = submit(rep, { now: Date.parse(rep.provenance.timestamp) + 1000 });
      assert.deepEqual([res.accepted, res.statusCode, res.code], [false, 422, 'not-full']);
    }
    const forged = await generateRealReport({ suite: 'quick' }); forged.suite = 'full';
    const bad = submit(forged, { now: Date.parse(forged.provenance.timestamp) + 1000 });
    assert.deepEqual([bad.accepted, bad.statusCode, bad.code], [false, 422, 'bad-signature']);
  });
  it('F2 & F3: rejects 30d replay with injected unsigned timestamp, ignores unsigned fields, never throws TypeError', () => {
    const oldTs = new Date(NOW_MS - 30 * 24 * HOUR_MS).toISOString();
    const withClaims = makeSignedReport({ timestamp: oldTs, withClaims: true }); withClaims.timestamp = NOW_ISO;
    assert.deepEqual([submit(withClaims).statusCode, submit(withClaims).code], [422, 'bad-signature']);
    const noClaims = makeSignedReport({ timestamp: oldTs, withClaims: false });
    Object.assign(noClaims, { timestamp: NOW_ISO, generatedAt: NOW_ISO }); noClaims.gatetest.timestamp = NOW_ISO;
    assert.deepEqual([submit(noClaims).statusCode, submit(noClaims).code], [400, 'timestamp-out-of-window']);
    const quickNoClaims = makeSignedReport({ suite: 'quick', withClaims: false }); quickNoClaims.suite = 'full';
    assert.deepEqual([submit(quickNoClaims).statusCode, submit(quickNoClaims).code], [422, 'not-full']);
    const freshNoClaims = makeSignedReport({ suite: 'full', withClaims: false });
    Object.assign(freshNoClaims, { findingsCount: 999, blockingCount: 888, commitSha: '1111111111111111', digest: '0'.repeat(64) });
    const ok = submit(freshNoClaims);
    assert.deepEqual([ok.accepted, ok.record.commitSha, ok.record.findingsCount, ok.record.blockingCount], [true, REPO_SHA, 0, 0]);
    assert.notEqual(ok.record.digest, '0'.repeat(64));
    const bareProv = { timestamp: NOW_ISO, scope: { suite: 'full' } };
    const badResults = makeSignedReport({ withClaims: false }); badResults.results = 'not-an-array';
    for (const [rep, code] of [[{ provenance: bareProv, signature: signProvenance(bareProv, TEST_KEY) }, 'bad-signature'], [badResults, 'bad-signature'], [{ provenance: null, signature: { algorithm: 'HMAC-SHA256', keyId: 'x', signature: 'deadbeef' } }, 'bad-signature'], [makeSignedReport({ key: null }), 'unsigned'], [null, 'unsigned']]) {
      const res = submit(rep);
      assert.deepEqual([res.ok, res.accepted, res.statusCode, res.code], [false, false, 422, code]);
    }
  });

  it('F4 & F5: rejects incomplete/interrupted/skipped/report-only/filesExcluded; never uses engine.commit; aligns ADR-027 codes', async () => {
    for (const opts of [{ reportOnly: true }, { emptyDir: true }]) {
      const rep = await generateRealReport({ suite: 'full', ...opts });
      const res = submit(rep, { now: Date.parse(rep.provenance.timestamp) + 1000 });
      assert.deepEqual([res.accepted, res.statusCode, res.code], [false, 422, 'not-full']);
      assert.ok(res.notChecked.length > 0);
    }
    const badReports = [
      { summaryPatch: { interrupted: { signal: 'SIGTERM', running: ['security'], notStarted: ['lint'] } } },
      { summaryPatch: { results: [{ module: 'security', status: 'passed', checks: [] }, { module: 'e2e', status: 'skipped', checks: [] }] } },
      { provPatch: { modules: { ran: ['security'], skipped: 2, deferred: [] } } },
      { summaryPatch: { skippedNotChecked: [{ module: 'go', reason: 'missing' }] } },
      { summaryPatch: { reportSummary: { skippedNotChecked: 1 } } },
      { summaryPatch: { notChecked: [{ path: 'huge.js', bytes: 5e6, limitBytes: 1e6 }] } },
      { summaryPatch: { coverage: { truncated: true, filesAnalysed: 200, filesInRepo: 6101 } } },
      { summaryPatch: { reportSummary: { filesRead: 10, filesTotal: 1000, filesExcluded: Infinity } } },
      { summaryPatch: { reportSummary: { filesRead: 400, filesTotal: 420, filesExcluded: 20 } } },
      { summaryPatch: { reportSummary: { filesRead: 420, filesTotal: 420, filesExcluded: NaN } } },
      { summaryPatch: { diffOnly: true } }, { summaryPatch: { budgetLimited: true } }, { summaryPatch: { deferred: [{ module: 'mutation', reason: 'budget' }] } },
      { provPatch: { gateStatus: null } }, { provPatch: { gateStatus: 'partial' } }, { provPatch: { gateStatus: 'UNKNOWN' } },
      { summaryPatch: { reportSummary: { budget: { deferredCount: NaN, deferred: [] } } } },
      { summaryPatch: { reportSummary: { budget: { deferredCount: -1, deferred: [] } } } },
      { summaryPatch: { reportSummary: { budget: { deferredCount: 0, deferred: ['lint'] } } } },
    ].map(makeSignedReport);
    for (const rep of badReports) { const res = submit(rep); assert.deepEqual([res.accepted, res.statusCode, res.code], [false, 422, 'not-full']); assert.ok(res.notChecked.length > 0); }

    const noGit = await generateRealReport({ suite: 'full', repoCommit: null, engineCommit: ENGINE_SHA });
    assert.deepEqual([noGit.provenance.engine.commit, noGit.provenance.git.commit], [ENGINE_SHA, null]);
    const miss = submit(noGit, { now: Date.parse(noGit.provenance.timestamp) + 1000 });
    assert.deepEqual([miss.statusCode, miss.code], [422, 'missing-commit']);

    const valid = makeSignedReport();
    assert.deepEqual([submit(valid, { commitSha: 'deadbeef1234567' }).statusCode, submit(valid, { commitSha: 'deadbeef1234567' }).code], [422, 'commit-mismatch']);
    assert.deepEqual([submit(valid, { payloadBytes: MAX_REPORT_BYTES + 1 }).statusCode, submit(valid, { payloadBytes: MAX_REPORT_BYTES + 1 }).code], [413, 'too-large']);
    assert.deepEqual([submit(valid, { repo: 'ccantynz/merjax.com' }).statusCode, submit(valid, { repo: 'ccantynz/merjax.com' }).code], [403, 'repo-not-in-scope']);
  });

  it('F6 & CLI: flags future acceptedAt red, rejects non-finite/<=0 windows & bad slugs, formats exit 4 non-silently', () => {
    assert.equal(ESTATE_FRESHNESS_MAX_AGE_MS, 26 * HOUR_MS);
    const mixed = evaluateEstateFreshness({
      expectedRepos: ['ccantynz/tallrig', 'ccantynz/merjax.com', 'ccantynz/sazvy'],
      latestByRepo: { 'ccantynz/tallrig': { acceptedAt: new Date(NOW_MS - 12 * HOUR_MS).toISOString(), commitSha: REPO_SHA }, 'ccantynz/merjax.com': { acceptedAt: new Date(NOW_MS - 27 * HOUR_MS).toISOString(), commitSha: REPO_SHA } },
      now: NOW_MS,
    });
    assert.deepEqual([mixed.status, mixed.platforms[0].status, mixed.platforms[1].reason, mixed.platforms[2].reason], ['red', 'green', 'stale_over_26h', 'never_reported']);

    const future = evaluateEstateFreshness({ expectedRepos: ['ccantynz/tallrig'], latestByRepo: { 'ccantynz/tallrig': { acceptedAt: new Date(NOW_MS + 60_000).toISOString(), commitSha: REPO_SHA } }, now: NOW_MS });
    assert.deepEqual([future.status, future.healthy, future.platforms[0].status, future.platforms[0].reason], ['red', false, 'red', 'future_timestamp']);

    const valid = makeSignedReport();
    for (const bad of [Infinity, -Infinity, NaN, 0, -1]) {
      assert.equal(evaluateEstateFreshness({ expectedRepos: ['ccantynz/tallrig'], latestByRepo: { 'ccantynz/tallrig': { acceptedAt: NOW_ISO } }, maxAgeMs: bad, now: NOW_MS }).reason, 'invalid_max_age');
      assert.equal(submit(valid, { maxPastMs: bad }).code, 'invalid-window');
      assert.equal(submit(valid, { maxFutureMs: bad }).code, 'invalid-window');
    }
    for (const badStore of [null, new Date(), new Set(), /re/]) {
      const r = evaluateEstateFreshness({ expectedRepos: ['ccantynz/tallrig'], latestByRepo: badStore, now: NOW_MS });
      assert.deepEqual([r.status, r.reason], ['not_checked', 'intake_store_unreadable']);
    }
    assert.equal(evaluateEstateFreshness({ expectedRepos: ['ccantynz/tallrig'], latestByRepo: new Map([['ccantynz/tallrig', { acceptedAt: NOW_ISO, commitSha: REPO_SHA }]]), now: NOW_MS }).status, 'green');
    assert.deepEqual([normalizeRepo('ccantynz/tallrig'), normalizeRepo('ccantynz/merjax.com')], ['ccantynz/tallrig', 'ccantynz/merjax.com']);
    for (const badSlug of ['/', 'a/', '/b', '../a/b', '../b', 'a/..', './b', 'a/.', 'a//b', 'a/b/c', 'a b/c', '', null]) {
      assert.equal(normalizeRepo(badSlug), '');
      assert.deepEqual([submit(valid, { repo: badSlug, tokenRepo: badSlug }).statusCode, submit(valid, { repo: badSlug, tokenRepo: badSlug }).code], [403, 'repo-not-in-scope']);
    }
    assert.equal(SUBMIT_FAILURE_EXIT_CODE, 4);
    const netErr = formatSubmitFailure(new Error('ECONNREFUSED Bearer gtes_secret1234567890'));
    assert.deepEqual([netErr.exitCode, netErr.ok], [4, false]);
    assert.doesNotMatch(netErr.message, /gtes_secret/);
    assert.match(formatSubmitFailure({ ok: false, accepted: false, statusCode: 403, code: 'repo-not-in-scope' }).message, /SUBMIT: REJECTED 403 repo-not-in-scope/);
    const leak = formatSubmitFailure({ statusCode: 401, reason: 'bad gtes_secret123', detail: 'https://u:pass@host?token=abc&api_key=k9 Basic dXNlcjpwYXNz x-api-key: topsecret' });
    for (const secret of ['gtes_secret123', 'u:pass', 'abc', 'k9', 'dXNlcjpwYXNz', 'topsecret']) assert.equal(leak.message.includes(secret), false, `leaked ${secret}: ${leak.message}`);
  });

  it('R2 hardening (B1–B3): safe git HEAD reading, malformed results in verifyReport, out-of-range numeric timestamps', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f240-git-'));
    try {
      const secretFile = path.join(tmp, 'secret');
      fs.writeFileSync(secretFile, `${REPO_SHA}\n`);
      const makeRepo = (name, setup) => { const d = path.join(tmp, name); fs.mkdirSync(path.join(d, '.git'), { recursive: true }); setup(d); return buildProvenance({}, { projectRoot: d }).git.commit; };
      assert.equal(makeRepo('detached', (d) => fs.writeFileSync(path.join(d, '.git', 'HEAD'), `${REPO_SHA}\n`)), REPO_SHA);
      assert.equal(makeRepo('packed', (d) => { fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'ref: refs/heads/main\n'); fs.writeFileSync(path.join(d, '.git', 'packed-refs'), `# pack-refs\n${REPO_SHA} refs/heads/main\n`); }), REPO_SHA);
      assert.equal(makeRepo('trav', (d) => fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'ref: ../../secret\n')), null);
      assert.equal(makeRepo('symhead', (d) => fs.symlinkSync(secretFile, path.join(d, '.git', 'HEAD'))), null);
      assert.equal(makeRepo('symdir', (d) => { fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'ref: refs/heads/secret\n'); fs.mkdirSync(path.join(d, '.git', 'refs'), { recursive: true }); fs.symlinkSync(tmp, path.join(d, '.git', 'refs', 'heads')); }), null);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }

    for (const badResults of [[null], [{ checks: 42 }]]) {
      const rep = makeSignedReport({ withClaims: false }); rep.results = badResults;
      const v = verifyReport(rep, TEST_KEY);
      assert.deepEqual([v.ok, v.reason], [false, 'report results entries must be objects with array checks']);
    }
    const valid = makeSignedReport();
    for (const extreme of [1e20, -1e20, Number.MAX_SAFE_INTEGER]) {
      assert.deepEqual([submit(valid, { now: extreme }).statusCode, submit(valid, { now: extreme }).code], [400, 'timestamp-out-of-window']);
      assert.deepEqual([submit(makeSignedReport({ provPatch: { timestamp: extreme }, withClaims: false })).statusCode, submit(makeSignedReport({ provPatch: { timestamp: extreme }, withClaims: false })).code], [400, 'timestamp-out-of-window']);
      assert.equal(evaluateEstateFreshness({ expectedRepos: ['ccantynz/tallrig'], latestByRepo: { 'ccantynz/tallrig': { acceptedAt: NOW_ISO } }, now: extreme }).reason, 'invalid_clock');
      assert.equal(evaluateEstateFreshness({ expectedRepos: ['ccantynz/tallrig'], latestByRepo: { 'ccantynz/tallrig': { acceptedAt: extreme } }, now: NOW_MS }).platforms[0].reason, 'never_reported');
    }
  });
});
