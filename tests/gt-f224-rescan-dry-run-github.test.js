'use strict';

// Control-pair tests for [GT-F.224] ADR-026 Stage 1 deploy dry-run CLI & Stage 3 GitHub PR discovery twin.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BUDGET_POOL, fetchOpenPrHeads, fetchGithubOpenPrHeads, parseGithubOpenPrsResponse, runEngineFixRescanSweep } = require('../website/app/lib/engine-fix-rescan-worker');
const { makeLiveFetcher } = require('../scripts/ops/engine-fix-rescan-dry-run');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts/ops/engine-fix-rescan-dry-run.js');
const FIXTURE = path.join(ROOT, 'docs/contracts/open-pr-heads.v1.json');
const ENGINE_VER = '7c7a331687e2f0b4d95a1c6e3b8f204d5a9c7e11';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const EVT_1 = '3f2b8c1e-0d4a-4b7e-9a51-6c2d8e4f1a07';
const TEST_CRED = 'unit-test-bearer-credential-never-echoed';
const PUBLIC_DNS = { lookup: async () => [{ address: '140.82.121.6', family: 4 }] };

const runDryCli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env } });

describe('[GT-F.224] ADR-026 Stage 1 deploy dry-run CLI', () => {
  it('Control 1: dry-run CLI against open-pr-heads.v1 fixture reports exact eligibleCount, scan-box minutes, launched=0', () => {
    const res = runDryCli(['--fixture', FIXTURE, '--engine-version', ENGINE_VER, '--json'], { GATETEST_ENGINE_RESCAN: 'on', GATETEST_ENGINE_FIX_RESCANS: '1' });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.deepEqual(
      { mode: out.mode, status: out.status, ver: out.engineVersion, el: out.eligibleCount, sk: out.skippedCount, wl: out.wouldLaunch, l: out.launched, min: out.estimatedScanBoxMinutes, pool: out.budgetPool, cap: out.countsAgainstCustomerCap },
      { mode: 'dry', status: 'OK', ver: ENGINE_VER, el: 1, sk: 1, wl: 1, l: 0, min: 4.17, pool: BUDGET_POOL, cap: false },
    );
    assert.deepEqual(out.notCheckedRepos, []);
    assert.equal(out.scheduled[0].prNumber, 42);
    assert.equal(out.reasons.missing_supersedes_event_id, 1);
  });

  it('Control 2: --stored-rows cross-check, --prior-rescans dedup, and empty/incomplete fixtures fail closed', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f224-dry-'));
    try {
      const agreePath = path.join(tmp, 'agree.json');
      const disagreePath = path.join(tmp, 'disagree.json');
      const priorPath = path.join(tmp, 'prior.json');
      const emptyPath = path.join(tmp, 'empty.json');
      const partialPath = path.join(tmp, 'partial.json');
      fs.writeFileSync(agreePath, JSON.stringify([{ event_id: EVT_1, status: 'error', scan_complete: false }]));
      fs.writeFileSync(disagreePath, JSON.stringify({ [EVT_1]: { status: 'passed', scanComplete: true } }));
      fs.writeFileSync(priorPath, JSON.stringify([{ repo: 'acme/widgets', headSha: SHA_A, engineVersion: ENGINE_VER }]));
      fs.writeFileSync(emptyPath, '[]');
      fs.writeFileSync(partialPath, JSON.stringify({ ok: true, repository: 'acme/widgets', pull_requests: [], next_cursor: 41 }));

      assert.equal(JSON.parse(runDryCli(['--fixture', FIXTURE, '--stored-rows', agreePath, '--engine-version', ENGINE_VER, '--json']).stdout).eligibleCount, 1);
      const dis = JSON.parse(runDryCli(['--fixture', FIXTURE, '--stored-rows', disagreePath, '--engine-version', ENGINE_VER, '--json']).stdout);
      assert.deepEqual({ el: dis.eligibleCount, l: dis.launched, r: dis.reasons.skipped_disagree }, { el: 0, l: 0, r: 1 });
      const dedup = JSON.parse(runDryCli(['--fixture', FIXTURE, '--stored-rows', agreePath, '--prior-rescans', priorPath, '--engine-version', ENGINE_VER, '--json']).stdout);
      assert.deepEqual({ el: dedup.eligibleCount, r: dedup.reasons.already_rescanned_for_version }, { el: 0, r: 1 });

      for (const badFix of [emptyPath, partialPath]) {
        const bad = runDryCli(['--fixture', badFix, '--engine-version', ENGINE_VER, '--json']);
        assert.equal(bad.status, 2);
        assert.equal(JSON.parse(bad.stdout).status, 'NOT_CHECKED');
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('Control 3 (negative): bad args, proto keys, conflicting flags, missing fixture/token, and pagination limits fail closed', async () => {
    const cases = [
      [['--fixture', FIXTURE, '--engine-version', 'bad-sha', '--json'], {}, 'not_checked'],
      [['--fixture', path.join(ROOT, 'does-not-exist-fixture.json'), '--engine-version', ENGINE_VER, '--json'], {}, 'not_checked'],
      [['--fixture', FIXTURE, '--token', 'nope', '--engine-version', ENGINE_VER, '--json'], {}, 'invalid_args'],
      [['toString', 'x', '--fixture', FIXTURE, '--json'], {}, 'invalid_args'],
      [['constructor', 'x', '--fixture', FIXTURE, '--json'], {}, 'invalid_args'],
      [['--fixture', FIXTURE, '--repo', 'acme/widgets', '--json'], {}, 'invalid_args'],
      [['--fixture', FIXTURE, '--host-url', 'https://api.github.com', '--json'], {}, 'invalid_args'],
      [['--provider', 'github', '--repo', 'acme/widgets', '--engine-version', ENGINE_VER, '--json'], { GITHUB_TOKEN: '' }, 'not_checked'],
    ];
    for (const [args, env, reason] of cases) {
      const res = runDryCli(args, env);
      assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}`);
      const out = JSON.parse(res.stdout);
      assert.deepEqual({ status: out.status, launched: out.launched, reason: out.reason }, { status: 'NOT_CHECKED', launched: 0, reason });
    }
    const ghTrunc = await makeLiveFetcher('github', { env: { GITHUB_TOKEN: TEST_CRED }, fetchGithub: async ({ page }) => ({ status: 'OK', ok: true, pullRequests: [], hasMore: true, nextPage: page + 1 }) })('acme/widgets');
    const ghStall = await makeLiveFetcher('github', { env: { GITHUB_TOKEN: TEST_CRED }, fetchGithub: async ({ page }) => ({ status: 'OK', ok: true, pullRequests: [], hasMore: true, nextPage: page }) })('acme/widgets');
    const mjStall = await makeLiveFetcher('merjax', { hostUrl: 'https://merjax.com', env: { GATETEST_MERJAX_CALLBACK_SECRET: TEST_CRED }, fetchMerjax: async ({ before }) => ({ status: 'OK', ok: true, pullRequests: [], nextCursor: before === null ? 50 : 50 }) })('acme/widgets');
    for (const r of [ghTrunc, ghStall, mjStall]) assert.deepEqual({ status: r.status, ok: r.ok, reason: r.reason, prs: r.pullRequests }, { status: 'NOT_CHECKED', ok: false, reason: 'pagination_limit_exceeded', prs: [] });
  });
});

describe('[GT-F.224] ADR-026 Stage 3 GitHub open-PR discovery twin', () => {
  it('Control 4: valid 200 GitHub PR list normalizes to open-pr-heads.v1, hydrates gatetest, parses Link pagination, feeds sweep', async () => {
    let seenUrl = '';
    let seenInit = null;
    const rawPrs = [
      { number: 77, state: 'open', draft: false, auto_merge: { enabled_by: { login: 'bot' } }, updated_at: '2026-12-01T12:00:00Z', head: { sha: SHA_A.toUpperCase(), ref: 'feature/retry' }, base: { sha: SHA_B, ref: 'main', repo: { full_name: 'acme/widgets' } } },
      { number: 0, state: 'open', head: { sha: SHA_B, ref: 'bad-num' }, base: { sha: SHA_A, ref: 'main' } },
    ];
    const res = await fetchGithubOpenPrHeads({
      token: TEST_CRED, repository: 'acme/widgets', perPage: 25, page: 1, dnsAdapter: PUBLIC_DNS,
      fetchImpl: async (url, init) => { seenUrl = url; seenInit = init; return { status: 200, headers: { get: (k) => (k.toLowerCase() === 'link' ? '<https://api.github.com/repos/acme/widgets/pulls?page=2>; rel="next"' : null) }, json: async () => rawPrs }; },
      lookupLatestByRepoSha: async (repo, sha) => (repo === 'acme/widgets' && sha === SHA_A ? { event_id: EVT_1, status: 'error', scan_complete: false, rescan_reason: 'cut' } : null),
    });
    assert.deepEqual({ status: res.status, ok: res.ok, nextPage: res.nextPage, hasMore: res.hasMore, len: res.pullRequests.length }, { status: 'OK', ok: true, nextPage: 2, hasMore: true, len: 1 });
    assert.match(seenUrl, /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/pulls\?/);
    assert.deepEqual({ redirect: seenInit.redirect, auth: seenInit.headers.Authorization, acc: seenInit.headers.Accept, ver: seenInit.headers['X-GitHub-Api-Version'] }, { redirect: 'manual', auth: `Bearer ${TEST_CRED}`, acc: 'application/vnd.github+json', ver: '2022-11-28' });
    const pr = res.pullRequests[0];
    assert.deepEqual({ number: pr.number, sha: pr.sha, headSha: pr.headSha, ref: pr.ref, head_ref: pr.head_ref, repo: pr.repository, evt: pr.gatetest.event_id }, { number: 77, sha: SHA_A, headSha: SHA_A, ref: 'feature/retry', head_ref: 'refs/heads/feature/retry', repo: 'acme/widgets', evt: EVT_1 });
    const sweep = await runEngineFixRescanSweep({ repositories: ['acme/widgets'], targetEngineVersion: ENGINE_VER, env: { GATETEST_ENGINE_RESCAN: 'dry' }, fetchOpenHeads: async () => res });
    assert.deepEqual({ el: sweep.eligibleCount, l: sweep.launched, pr: sweep.scheduled[0].prNumber }, { el: 1, l: 0, pr: 77 });
  });

  it('Control 5 (negative): SSRF, creds-in-URL, redirects, 429/401/500, ReDoS/stalled Link, perPage=0, corrupt JSON fail closed without token echo', async () => {
    let preflightCalls = 0;
    const countFetch = async () => { preflightCalls += 1; return { status: 200, json: async () => [] }; };
    const loopbackDns = { lookup: async () => [{ address: '127.0.0.1', family: 4 }] };
    const blocked = [
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', apiBaseUrl: 'http://api.github.com', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', apiBaseUrl: 'https://u:p@api.github.com', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', apiBaseUrl: 'https://evil.example', dnsAdapter: loopbackDns, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: '', repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'bad/repo/extra', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
      await fetchOpenPrHeads({ hostUrl: 'https://u:p@merjax.com', token: TEST_CRED, repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
    ];
    assert.equal(preflightCalls, 0);
    assert.deepEqual([blocked[0].reason, blocked[1].reason, blocked[3].reason, blocked[4].reason, blocked[5].reason], ['insecure_host_protocol', 'credentials_in_url', 'missing_discovery_config', 'invalid_repository', 'credentials_in_url']);
    assert.match(blocked[2].reason, /^ssrf_blocked:/);
    for (const b of blocked) assert.deepEqual({ s: b.status, ok: b.ok, prs: b.pullRequests, leak: JSON.stringify(b).includes(TEST_CRED) }, { s: 'NOT_CHECKED', ok: false, prs: [], leak: false });

    const httpCases = [
      [{ status: 302, headers: { get: () => 'https://attacker.example/steal' }, json: async () => [] }, 'discovery_redirect_refused'],
      [{ status: 429, json: async () => ({ message: 'rate limit' }) }, 'rate_limited'],
      [{ status: 401, json: async () => ({ message: 'bad credentials' }) }, 'auth_rejected'],
      [{ status: 500, json: async () => ({ message: 'boom' }) }, 'http_500'],
      [{ status: 200, json: async () => ({ not: 'an-array' }) }, 'invalid_response'],
      [{ status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } }, 'invalid_response'],
    ];
    for (const [resp, reason] of httpCases) {
      const out = await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: async () => resp });
      assert.deepEqual({ status: out.status, ok: out.ok, reason: out.reason, pullRequests: out.pullRequests, leak: JSON.stringify(out).includes(TEST_CRED) }, { status: 'NOT_CHECKED', ok: false, reason, pullRequests: [], leak: false });
    }
    const netErr = await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: async () => { throw new Error(`ECONNRESET ${TEST_CRED}`); } });
    assert.deepEqual({ s: netErr.status, r: netErr.reason, leak: JSON.stringify(netErr).includes(TEST_CRED) }, { s: 'NOT_CHECKED', r: 'discovery_fetch_error', leak: false });
    assert.equal(parseGithubOpenPrsResponse([], { httpStatus: 200, perPage: 0 }).hasMore, false);
    assert.equal(parseGithubOpenPrsResponse([], { httpStatus: 200, page: 2, linkHeader: '<https://api.github.com/repos/a/b/pulls?page=2>; rel="next"' }).hasMore, false);
    assert.equal(parseGithubOpenPrsResponse([], { httpStatus: 200, page: 1, linkHeader: `<${'a'.repeat(50000)}; rel="next"` }).hasMore, false);
    const badHydrate = await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: async () => ({ status: 200, json: async () => [{ number: 1, state: 'open', head: { sha: SHA_A, ref: 'x' }, base: { sha: SHA_B, ref: 'main' } }] }), lookupLatestByRepoSha: async () => ({ gatetest: ['bad'], gatetest_request: 'nope' }) });
    assert.deepEqual({ gt: badHydrate.pullRequests[0].gatetest, req: badHydrate.pullRequests[0].gatetest_request }, { gt: null, req: null });
  });
});
