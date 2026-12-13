'use strict';

/**
 * Bundle W1 control-pair tests:
 *   1. GT-F.266 — ADR-029 hosted amber partial verdicts across gate-verdict,
 *      customer-scan-payload, github-callback, and Merjax callback.
 *   2. GT-F.224 — ADR-026 Stage 1 dark engine-fix rescan worker & callback
 *      metadata (`source`, `engine_version`, `supersedes_event_id`).
 *   3. GT-D.8  — Decision D-AN public grade page guard across grade-page,
 *      /r/[owner]/[repo]/page.tsx, and /site/[domain]/page.tsx.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { computeGateVerdict, commitStateOf, hostedVerdictOf, hostedVerdictSummaryOf } = require('../website/app/lib/gate-verdict');
const { customerDetails, customerHostedVerdict } = require('../website/app/lib/customer-scan-payload');
const { buildDescription, buildMarkdownComment, sendGithubCallback } = require('../website/app/lib/github-callback');
const { buildGluecronPayload: buildMerjaxPayload, engineFixArgsOf } = require('../website/app/lib/gluecron-callback'); // retired-ok: existing compatibility filename and export name
const {
  ENGINE_FIX_SOURCE,
  BUDGET_POOL,
  validateVerdictEngineFixPayload,
  fetchOpenPrHeads,
  runEngineFixRescanSweep,
} = require('../website/app/lib/engine-fix-rescan-worker');
const {
  resolveGradePage,
  resolveSiteGradePage,
  buildGradeResponseHeaders,
} = require('../website/app/lib/grade-page');
const store = require('../website/app/lib/scan-history-store');
const ledger = require('./helpers/schema-ledger');

const SHA = 'a'.repeat(40);
const ENGINE_VER = '7c7a331687e2f0b4d95a1c6e3b8f204d5a9c7e11';
const EVT_OLD = '3f2b8c1e-0d4a-4b7e-9a51-6c2d8e4f1a07';
const EVT_NEW = '7d1c4e52-9b3a-4f6e-8a20-3e5b9c1d7f44';

function cleanScan(over = {}) {
  return {
    status: 'complete',
    engine: 'cli',
    totalIssues: 0,
    duration: 1200,
    modules: [
      { name: 'syntax', status: 'passed', checks: 5, issues: 0, duration: 10 },
      { name: 'secrets', status: 'passed', checks: 8, issues: 0, duration: 20 },
      { name: 'security', status: 'passed', checks: 12, issues: 0, duration: 30 },
    ],
    findings: [],
    findingSummary: { total: 0, blocking: 0, softErrors: 0 },
    engineMeta: { gateStatus: 'PASSED', deferred: [] },
    ...over,
  };
}

describe('Bundle W1 — GT-F.266 (ADR-029 hosted amber partial verdicts)', () => {
  it('Control 1: complete clean scan is green across gate-verdict, GitHub, and Merjax', () => {
    const scan = cleanScan();
    const verdict = computeGateVerdict(scan, 'strict');
    assert.equal(verdict.state, 'success');
    assert.equal(verdict.amber, false);
    assert.equal(verdict.hostedVerdict.tone, 'green');
    assert.equal(verdict.hostedVerdict.state, 'passed');

    assert.equal(buildDescription(scan, 'strict'), 'All 3 modules passed — 0 issues found');
    const comment = buildMarkdownComment('acme/widget', SHA, scan, null, 'strict');
    assert.match(comment, /## ● GateTest — All checks passed/);

    const payload = buildMerjaxPayload({ repository: 'acme/widget', sha: SHA, scanResult: scan });
    assert.equal(payload.status, 'passed');
    assert.equal(payload.summary, '3 modules passed, 0 issues');
    assert.deepEqual(Object.keys(payload), [
      'repository', 'sha', 'ref', 'status', 'summary', 'coverage', 'pullRequestNumber', 'retryable', 'details', 'durationMs',
    ]);
    assert.equal(payload.details.hostedVerdict, undefined);
  });

  it('Control 2: partial scan with not-checked module is amber and never green', () => {
    const scan = cleanScan({
      modules: [
        { name: 'syntax', status: 'passed', checks: 5, issues: 0, duration: 10 },
        { name: 'cveFeed', status: 'skipped', checks: 0, issues: 0, duration: 5, skipped: 'NOT CHECKED: 2 advisories without detail', notChecked: 'NOT CHECKED: 2 advisories without detail' },
      ],
    });
    const verdict = computeGateVerdict(scan, 'strict');
    assert.equal(verdict.state, 'success');
    assert.equal(verdict.amber, true);
    assert.equal(verdict.hostedVerdict.tone, 'amber');
    assert.equal(verdict.hostedVerdict.state, 'passed_with_not_checked');
    assert.match(hostedVerdictSummaryOf(scan), /\[AMBER\] Passed, with 1 not checked/);

    const desc = buildDescription(scan, 'strict');
    assert.doesNotMatch(desc, /All \d+ modules? passed/);
    assert.match(desc, /not checked/i);

    const comment = buildMarkdownComment('acme/widget', SHA, scan, null, 'strict');
    assert.match(comment, /## ◐ GateTest — Passed, with 1 not checked/);
    assert.doesNotMatch(comment, /All checks passed/);

    const payload = buildMerjaxPayload({ repository: 'acme/widget', sha: SHA, scanResult: scan });
    assert.equal(payload.status, 'passed');
    assert.match(payload.summary, /Passed, with 1 not checked/);
    assert.match(payload.summary, /`cveFeed`/);
    assert.equal(payload.details.hostedVerdict.tone, 'amber');
    assert.match(payload.details.hostedVerdictSummary, /\[AMBER\]/);
  });

  it('Control 3: paid scan with unread files names them and offers a free re-scan (unpaid does not)', () => {
    const scan = cleanScan({ unreadPaths: ['vendor/bundle.js', 'src/huge.js'] });
    const paidVerdict = computeGateVerdict(scan, 'strict', { isPaidScan: true });
    assert.equal(paidVerdict.amber, true);
    assert.equal(paidVerdict.hostedVerdict.freeRescanOffered, true);
    assert.deepEqual(paidVerdict.hostedVerdict.unreadFiles, ['src/huge.js', 'vendor/bundle.js']);

    const paidComment = buildMarkdownComment('acme/widget', SHA, scan, null, 'strict', { isPaidScan: true });
    assert.match(paidComment, /## ◐ GateTest — Passed, with 2 not checked/);
    assert.match(paidComment, /src\/huge\.js/);
    assert.match(paidComment, /Free re-scan offered:/);

    const unpaidVerdict = computeGateVerdict(scan, 'strict', { isPaidScan: false });
    assert.equal(unpaidVerdict.amber, true);
    assert.equal(unpaidVerdict.hostedVerdict.freeRescanOffered, false);
    const unpaidComment = buildMarkdownComment('acme/widget', SHA, scan, null, 'strict', { isPaidScan: false });
    assert.doesNotMatch(unpaidComment, /Free re-scan offered:/);
  });

  it('Control 4: customerHostedVerdict and customerDetails strip workspace roots and route hostile reasons', () => {
    const WORK = '/var/lib/gatetest/scan-work/job-9';
    const raw = {
      blockingCount: 0,
      applicableChecks: 10,
      isPaidScan: true,
      notCheckedItems: [
        { name: 'cveFeed', reason: `connect ECONNREFUSED 10.0.0.5:5432 at ${WORK}/a.js` },
        `${WORK}/secret-check`,
        '/opt/gatetest/internal/raw-check',
      ],
      unreadFiles: [`${WORK}/src/app.js`, '../../etc/passwd', '/etc/shadow'],
    };
    const serialized = customerHostedVerdict(raw, { workspaceRoot: WORK });
    assert.equal(serialized.tone, 'amber');
    assert.equal(serialized.notCheckedReasons.length, 3);
    assert.equal(serialized.notCheckedReasons[1].name, 'secret-check');
    assert.equal(serialized.notCheckedReasons[2].name, 'unnamed check');
    assert.deepEqual(serialized.unreadFiles, ['src/app.js']);
    assert.doesNotMatch(JSON.stringify(serialized), /ECONNREFUSED|10\.0\.0\.5|\/var\/lib|\/opt\/gatetest|etc\/passwd|etc\/shadow|raw-check/);

    const details = customerDetails({ totalIssues: 0, hostedVerdict: raw });
    assert.equal(details.hostedVerdict.tone, 'amber');
    assert.doesNotMatch(JSON.stringify(details.hostedVerdict), /ECONNREFUSED|10\.0\.0\.5|\/var\/lib/);
  });

  it('Control 5: ADR-029 invariant — blocking stays red, and error states (cut/crash/read refusal) stay error, never amber', () => {
    const blocking = cleanScan({
      totalIssues: 1,
      findings: [{ module: 'security', rule: 'security:sqli', severity: 'error', blocking: true, inDiff: true, file: 'src/a.js', line: 5, message: 'sqli' }],
      findingSummary: { total: 1, blocking: 1, softErrors: 0 },
      changedFiles: 1,
    });
    const red = computeGateVerdict(blocking, 'strict');
    assert.equal(red.state, 'failure');
    assert.equal(red.amber, false);
    assert.equal(red.hostedVerdict.tone, 'red');

    const crashed = cleanScan({
      modules: [
        { name: 'syntax', status: 'passed', checks: 1, issues: 0, duration: 1 },
        { name: 'security', status: 'skipped', checks: 0, issues: 0, duration: 1, crashed: 'timeout' },
      ],
    });
    const crashedVerdict = computeGateVerdict(crashed, 'strict');
    assert.equal(commitStateOf(crashed, crashedVerdict), 'error');
    assert.equal(crashedVerdict.amber, false);
    assert.equal(hostedVerdictOf(crashed).tone, 'amber');
  });
});

describe('Bundle W1 — GT-F.224 (ADR-026 Stage 1 engine-fix rescan worker & callback metadata)', () => {
  const headsFixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/contracts/open-pr-heads.v1.json'), 'utf8'));

  it('Control 1: dark flag OFF makes zero discovery calls and launches zero rescans', async () => {
    let fetchCalls = 0;
    let enqueueCalls = 0;
    const out = await runEngineFixRescanSweep({
      repositories: ['ccantynz/gatetest'],
      targetEngineVersion: ENGINE_VER,
      env: {},
      fetchOpenHeads: async () => { fetchCalls += 1; return headsFixture.example; },
      enqueueRescan: async () => { enqueueCalls += 1; return { enqueued: true }; },
    });
    assert.equal(out.mode, 'off');
    assert.equal(out.status, 'DISABLED');
    assert.equal(out.launched, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(enqueueCalls, 0);
  });

  it('Control 2: dry mode without discovery reports NOT_CHECKED (never 0 eligible)', async () => {
    const out = await runEngineFixRescanSweep({
      repositories: ['ccantynz/gatetest'],
      targetEngineVersion: ENGINE_VER,
      env: { GATETEST_ENGINE_RESCAN: 'dry' },
    });
    assert.equal(out.status, 'NOT_CHECKED');
    assert.equal(out.reason, 'no_discovery');
    assert.equal(out.launched, 0);
  });

  it('Control 3: dry mode plans from open-pr-heads.v1 fixture, cross-checks stored rows, enqueues nothing', async () => {
    let enqueueCalls = 0;
    const out = await runEngineFixRescanSweep({
      repositories: ['ccantynz/gatetest'],
      targetEngineVersion: ENGINE_VER,
      env: { GATETEST_ENGINE_RESCAN: 'dry' },
      fetchOpenHeads: async () => ({ httpStatus: 200, body: headsFixture.example }),
      lookupStoredRows: async (ids) => {
        const map = {};
        for (const id of ids) map[id] = { status: 'error', scanComplete: false };
        return map;
      },
      enqueueRescan: async () => { enqueueCalls += 1; return { enqueued: true }; },
    });
    assert.equal(out.mode, 'dry');
    assert.equal(out.dryRun, true);
    assert.equal(out.eligibleCount, 1);
    assert.equal(out.wouldLaunch, 1);
    assert.equal(out.launched, 0);
    assert.equal(enqueueCalls, 0);
    assert.equal(out.budgetPool, BUDGET_POOL);
    assert.equal(out.countsAgainstCustomerCap, false);
    assert.ok(out.estimatedScanBoxMinutes > 0);
  });

  it('Control 4: on mode enqueues low-priority dedicated-budget rescans and marks 404/429 repos NOT_CHECKED', async () => {
    const enqueued = [];
    const out = await runEngineFixRescanSweep({
      repositories: ['ccantynz/gatetest', 'ccantynz/rate-limited'],
      targetEngineVersion: ENGINE_VER,
      env: { GATETEST_ENGINE_RESCAN: 'on' },
      fetchOpenHeads: async (repo) => (
        repo === 'ccantynz/gatetest'
          ? { httpStatus: 200, body: headsFixture.example }
          : { httpStatus: 429, body: { error: 'Rate limit exceeded' } }
      ),
      lookupStoredRows: async (ids) => Object.fromEntries(ids.map((id) => [id, { status: 'error', scanComplete: false }])),
      enqueueRescan: async (job) => { enqueued.push(job); return { enqueued: true }; },
    });
    assert.equal(out.launched, 1);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].priority, 'low');
    assert.equal(enqueued[0].countsAgainstCustomerCap, false);
    assert.equal(enqueued[0].metadata.source, ENGINE_FIX_SOURCE);
    assert.equal(enqueued[0].metadata.engineVersion, ENGINE_VER);
    assert.equal(out.notCheckedRepos.length, 1);
    assert.equal(out.notCheckedRepos[0].reason, 'rate_limited');

    const publicDns = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
    const failFetch = await fetchOpenPrHeads({
      hostUrl: 'https://merjax.com',
      token: 'secret',
      repository: 'ccantynz/gatetest',
      dnsAdapter: publicDns,
      fetchImpl: async () => ({ status: 404, json: async () => ({ error: 'not found' }) }),
    });
    assert.equal(failFetch.status, 'NOT_CHECKED');
    assert.equal(failFetch.ok, false);
  });

  it('Control 4b: fetchOpenPrHeads enforces HTTPS-only, ssrf-guard (loopback/metadata/mesh 10.77.0.0/24), and redirect: manual (no Bearer leak)', async () => {
    let fetchCalls = 0;
    const countingFetch = async () => { fetchCalls += 1; return { status: 200, json: async () => headsFixture.example }; };
    const literalDns = { lookup: async (host) => [{ address: host, family: host.includes(':') ? 6 : 4 }] };
    for (const hostUrl of ['http://merjax.com', 'https://127.0.0.1', 'https://169.254.169.254', 'https://10.77.0.1']) {
      const res = await fetchOpenPrHeads({ hostUrl, token: 'secret-token', repository: 'ccantynz/gatetest', dnsAdapter: literalDns, fetchImpl: countingFetch });
      assert.equal(res.status, 'NOT_CHECKED', `expected NOT_CHECKED for ${hostUrl}`);
      assert.equal(res.ok, false, `expected ok=false for ${hostUrl}`);
    }
    assert.equal(fetchCalls, 0, 'blocked SSRF/insecure targets must never invoke fetch');

    let redirectInit = null;
    const publicDns = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
    const redirRes = await fetchOpenPrHeads({
      hostUrl: 'https://merjax.com', token: 'secret-token', repository: 'ccantynz/gatetest', dnsAdapter: publicDns,
      fetchImpl: async (_url, init) => { redirectInit = init; return { status: 302, headers: { get: () => 'https://attacker.example/steal' }, json: async () => ({}) }; },
    });
    assert.equal(redirectInit.redirect, 'manual');
    assert.equal(redirRes.status, 'NOT_CHECKED');
    assert.equal(redirRes.reason, 'discovery_redirect_refused');

    let okInit = null;
    const okRes = await fetchOpenPrHeads({
      hostUrl: 'https://merjax.com', token: 'secret-token', repository: 'ccantynz/gatetest', dnsAdapter: publicDns,
      fetchImpl: async (_url, init) => { okInit = init; return { status: 200, json: async () => headsFixture.example }; },
    });
    assert.equal(okInit.redirect, 'manual');
    assert.equal(okRes.status, 'OK');
    assert.equal(okRes.ok, true);
  });

  it('Control 5: callback metadata adds source/engine_version/supersedes_event_id ONLY for engine_fix rescans', async () => {
    const scan = cleanScan();
    const ordinary = buildMerjaxPayload({ repository: 'acme/widget', sha: SHA, scanResult: scan, eventId: EVT_NEW });
    assert.equal('source' in ordinary, false);
    assert.equal('engine_version' in ordinary, false);
    assert.equal('supersedes_event_id' in ordinary, false);

    const jobMeta = engineFixArgsOf({ metadata: JSON.stringify({ source: ENGINE_FIX_SOURCE, engineVersion: ENGINE_VER, supersedesEventId: EVT_OLD }) });
    const rescanPayload = buildMerjaxPayload({ repository: 'acme/widget', sha: SHA, scanResult: scan, eventId: EVT_NEW, pullRequestNumber: 42, ...jobMeta });
    assert.equal(rescanPayload.source, ENGINE_FIX_SOURCE);
    assert.equal(rescanPayload.engine_version, ENGINE_VER);
    assert.equal(rescanPayload.supersedes_event_id, EVT_OLD);
    assert.deepEqual(validateVerdictEngineFixPayload(rescanPayload), { ok: true, errors: [] });
    assert.throws(() => buildMerjaxPayload({ repository: 'acme/widget', sha: SHA, scanResult: scan, eventId: EVT_NEW, source: ENGINE_FIX_SOURCE, engineVersion: 'bad-sha', supersedesEventId: EVT_OLD }));

    assert.match(buildDescription(scan, 'strict', jobMeta), /engine-fix 7c7a331/);
    const ghComment = buildMarkdownComment('acme/widget', SHA, scan, null, 'strict', jobMeta);
    assert.match(ghComment, /Rescanned after GateTest engine update/);
    assert.match(ghComment, new RegExp(EVT_OLD));

    const ghSent = await sendGithubCallback({
      repository: 'acme/widget', sha: SHA, pullRequestNumber: 42, scanResult: scan, token: 'tok', ...jobMeta,
      fetchImpl: async (url, init) => {
        if (url.includes('/contents/.gatetest.json')) return { ok: false, status: 404, json: async () => ({}) };
        if (url.includes('/statuses/')) return { ok: true, status: 201, json: async () => ({}) };
        if (init && init.method === 'GET') return { ok: true, status: 200, json: async () => [] };
        return { ok: true, status: 201, json: async () => ({ id: 1 }) };
      },
    });
    assert.equal(ghSent.statusSent, true);
    assert.deepEqual(ghSent.engineFix, { source: ENGINE_FIX_SOURCE, engine_version: ENGINE_VER, supersedes_event_id: EVT_OLD });
  });
});

describe('Bundle W1 — GT-D.8 (Public grade pages guard, dark flag, /r and /site)', () => {
  beforeEach(() => ledger.at(store.VISIBILITY_SCHEMA_VERSION));
  afterEach(() => ledger.reset());
  const ON = { GATETEST_GRADE_PAGES_ENABLED: '1' };

  function makeRepoSql(row, visibility = 'public') {
    const sql = (strings, ...vals) => {
      const text = strings.join('?');
      if (text.includes('FROM scan_history')) {
        const hit = vals[0] === store.hashRepoUrl(store.repoUrlFor('github.com', 'acme/widget'));
        const rows = hit && visibility ? [{ visibility, tier: 'full', total_issues: 0, total_modules: 2, module_summary: [], scannedAt: '2026-12-06T00:00:00Z' }] : [];
        return Promise.resolve(text.includes("visibility = 'public'") ? rows.filter((r) => r.visibility === 'public') : rows);
      }
      return Promise.resolve(row ? [row] : []);
    };
    return { sql };
  }

  function makeSiteSql(row, domain = 'example.com') {
    const sql = (strings, ...vals) => {
      const text = strings.join('?');
      const rows = vals[0] === store.hashRepoUrl(`https://${domain}`) && row ? [row] : [];
      return Promise.resolve(text.includes("visibility = 'public'") ? rows.filter((r) => r.visibility === 'public') : rows);
    };
    return { sql };
  }

  it('Control 1: flag OFF returns not_found with zero DB calls for both /r and /site', async () => {
    let dbCalls = 0;
    const repoOff = await resolveGradePage({ owner: 'acme', repo: 'widget', env: {}, getSql: () => { dbCalls += 1; return () => []; } });
    const siteOff = await resolveSiteGradePage({ domain: 'example.com', env: {}, getSql: () => { dbCalls += 1; return () => []; } });
    assert.deepEqual(repoOff, { kind: 'not_found' });
    assert.deepEqual(siteOff, { kind: 'not_found' });
    assert.equal(dbCalls, 0);
  });

  it('Control 2: invalid, traversal, IP, and internal domains fail closed before DB read', async () => {
    let dbCalls = 0;
    for (const domain of ['127.0.0.1', 'localhost', 'metadata.google.internal', 'printer.local', 'example.com:443', '../etc']) {
      const res = await resolveSiteGradePage({ domain, env: ON, getSql: () => { dbCalls += 1; return () => []; } });
      assert.deepEqual(res, { kind: 'not_found' }, `expected not_found for ${domain}`);
    }
    const badRepo = await resolveGradePage({ owner: 'acme', repo: 'a..b', env: ON, getSql: () => { dbCalls += 1; return () => []; } });
    assert.deepEqual(badRepo, { kind: 'not_found' });
    assert.equal(dbCalls, 0);
  });

  it('Control 3: valid public /r and /site scans return page + guard + public headers; private/opted-out/unrequested are indistinguishable 404', async () => {
    const repoRow = {
      repository: 'acme/widget', sha: SHA, completed_at: '2026-12-06T00:00:00Z',
      result_json: { modules: [{ name: 'syntax', status: 'passed' }, { name: 'secrets', status: 'passed' }], findings: [], summary: { trust: { mode: 'untrusted' } } },
    };
    const rOk = await resolveGradePage({ owner: 'acme', repo: 'widget', env: ON, getSql: () => makeRepoSql(repoRow, 'public').sql });
    assert.equal(rOk.kind, 'page');
    assert.equal(rOk.model.grade, 'A');
    assert.equal(rOk.guard.eligible, true);
    assert.equal(rOk.guard.canonicalPath, '/r/acme/widget');
    assert.equal(rOk.headers['X-Robots-Tag'], 'index, follow');

    const rOptOut = await resolveGradePage({ owner: 'acme', repo: 'widget', env: ON, getSql: () => makeRepoSql({ ...repoRow, opted_out: true }, 'public').sql });
    const rUnreq = await resolveGradePage({ owner: 'acme', repo: 'widget', env: ON, getSql: () => makeRepoSql({ ...repoRow, result_json: { ...repoRow.result_json, explicitlyRequested: false } }, 'public').sql });
    const rPriv = await resolveGradePage({ owner: 'acme', repo: 'widget', env: ON, getSql: () => makeRepoSql(repoRow, 'private').sql });
    assert.deepEqual(rOptOut, { kind: 'not_found' });
    assert.deepEqual(rUnreq, rPriv);
    assert.deepEqual(rOptOut, rPriv);

    const siteRow = {
      repo_hash: store.hashRepoUrl('https://example.com'), tier: 'web', total_issues: 0, total_modules: 2,
      module_summary: [{ name: 'headers', status: 'passed' }, { name: 'tls', status: 'passed' }], visibility: 'public', scannedAt: '2026-12-06T00:00:00Z',
    };
    const sOk = await resolveSiteGradePage({ domain: 'Example.COM', env: ON, getSql: () => makeSiteSql(siteRow, 'example.com').sql });
    assert.equal(sOk.kind, 'page');
    assert.equal(sOk.model.domain, 'example.com');
    assert.equal(sOk.model.grade, 'A');
    assert.equal(sOk.guard.canonicalPath, '/site/example.com');
    assert.equal(sOk.headers['X-Robots-Tag'], 'index, follow');

    const sPriv = await resolveSiteGradePage({ domain: 'example.com', env: ON, getSql: () => makeSiteSql({ ...siteRow, visibility: 'private' }, 'example.com').sql });
    const sOptOut = await resolveSiteGradePage({ domain: 'example.com', env: ON, getSql: () => makeSiteSql({ ...siteRow, opted_out: true }, 'example.com').sql });
    assert.deepEqual(sPriv, { kind: 'not_found' });
    assert.deepEqual(sOptOut, sPriv);

    const deniedHeaders = buildGradeResponseHeaders({ eligible: false });
    assert.equal(deniedHeaders['Cache-Control'], 'private, no-store');
    assert.equal(deniedHeaders['X-Robots-Tag'], 'noindex, nofollow');
  });

  it('Control 4: three-state honesty — unparsedFiles > 0 withholds passing grade and discloses coverage', async () => {
    const unparsedRepoRow = {
      repository: 'acme/widget', sha: SHA, completed_at: '2026-12-06T00:00:00Z',
      result_json: { modules: [{ name: 'syntax', status: 'passed' }], findings: [], summary: { trust: { mode: 'untrusted' } }, unparsedFiles: 4 },
    };
    const res = await resolveGradePage({ owner: 'acme', repo: 'widget', env: ON, getSql: () => makeRepoSql(unparsedRepoRow, 'public').sql });
    assert.equal(res.kind, 'page');
    assert.equal(res.guard.badgeState, 'NOT CHECKED');
    assert.equal(res.guard.canShowPassingGrade, false);
    assert.equal(res.model.grade, null);
    assert.equal(res.model.score, null);
    assert.ok(res.model.notChecked.some((n) => n.name === 'Coverage' && /4 file\(s\)/.test(n.reason)));
  });

  it('Control 5: grade-page-site.js fails closed when isEnabled is omitted; /r and /site pages are dark, guarded, and unlinked', async () => {
    const directSite = require('../website/app/lib/grade-page-site');
    let dbCalls = 0;
    const noFlagFn = await directSite.resolveSiteGradePage({ domain: 'example.com', env: ON, getSql: () => { dbCalls += 1; return () => []; } });
    assert.deepEqual(noFlagFn, { kind: 'not_found' });
    assert.equal(dbCalls, 0);

    const repoPage = fs.readFileSync(path.join(ROOT, 'website/app/r/[owner]/[repo]/page.tsx'), 'utf8');
    assert.match(repoPage, /resolveGradePage/);
    assert.match(repoPage, /guard\.eligible/);
    assert.match(repoPage, /X-Robots-Tag/);
    assert.match(repoPage, /notFound\(\)/);
    assert.doesNotMatch(repoPage, /claude|anthropic|openai/i);
    const sitePage = fs.readFileSync(path.join(ROOT, 'website/app/site/[domain]/page.tsx'), 'utf8');
    assert.match(sitePage, /resolveSiteGradePage/);
    assert.match(sitePage, /guard\.eligible/);
    assert.match(sitePage, /X-Robots-Tag/);
    assert.match(sitePage, /notFound\(\)/);
    assert.doesNotMatch(sitePage, /claude|anthropic|openai/i);
    for (const f of ['sitemap.ts', 'components/Footer.tsx', 'components/Nav.tsx']) {
      const p = path.join(ROOT, 'website/app', f);
      if (fs.existsSync(p)) assert.ok(!/['"`]\/(?:r|site)\//.test(fs.readFileSync(p, 'utf8')), f);
    }
  });
});
