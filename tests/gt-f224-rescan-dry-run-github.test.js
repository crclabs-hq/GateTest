'use strict';

// Control-pair tests for [GT-F.224] ADR-026 Stage 1 deploy dry-run CLI & Stage 3 GitHub PR discovery twin.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { BUDGET_POOL, fetchGithubOpenPrHeads, parseGithubOpenPrsResponse, runEngineFixRescanSweep } = require('../website/app/lib/engine-fix-rescan-worker');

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
    assert.equal(out.mode, 'dry');
    assert.equal(out.status, 'OK');
    assert.equal(out.engineVersion, ENGINE_VER);
    assert.equal(out.eligibleCount, 1);
    assert.equal(out.skippedCount, 1);
    assert.equal(out.wouldLaunch, 1);
    assert.equal(out.launched, 0);
    assert.equal(out.estimatedScanBoxMinutes, 4.17);
    assert.equal(out.budgetPool, BUDGET_POOL);
    assert.equal(out.countsAgainstCustomerCap, false);
    assert.deepEqual(out.notCheckedRepos, []);
    assert.equal(out.scheduled[0].prNumber, 42);
    assert.equal(out.reasons.missing_supersedes_event_id, 1);
  });

  it('Control 2: --stored-rows cross-check and --prior-rescans dedup behave identically to core planner', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f224-dry-'));
    try {
      const agreePath = path.join(tmp, 'agree.json');
      const disagreePath = path.join(tmp, 'disagree.json');
      const priorPath = path.join(tmp, 'prior.json');
      fs.writeFileSync(agreePath, JSON.stringify([{ event_id: EVT_1, status: 'error', scan_complete: false }]));
      fs.writeFileSync(disagreePath, JSON.stringify({ [EVT_1]: { status: 'passed', scanComplete: true } }));
      fs.writeFileSync(priorPath, JSON.stringify([{ repo: 'acme/widgets', headSha: SHA_A, engineVersion: ENGINE_VER }]));

      const ok = runDryCli(['--fixture', FIXTURE, '--stored-rows', agreePath, '--engine-version', ENGINE_VER, '--json']);
      assert.equal(ok.status, 0);
      assert.equal(JSON.parse(ok.stdout).eligibleCount, 1);

      const dis = runDryCli(['--fixture', FIXTURE, '--stored-rows', disagreePath, '--engine-version', ENGINE_VER, '--json']);
      assert.equal(dis.status, 0);
      const disJson = JSON.parse(dis.stdout);
      assert.equal(disJson.eligibleCount, 0);
      assert.equal(disJson.launched, 0);
      assert.equal(disJson.reasons.skipped_disagree, 1);

      const dedup = runDryCli(['--fixture', FIXTURE, '--stored-rows', agreePath, '--prior-rescans', priorPath, '--engine-version', ENGINE_VER, '--json']);
      assert.equal(dedup.status, 0);
      const dedupJson = JSON.parse(dedup.stdout);
      assert.equal(dedupJson.eligibleCount, 0);
      assert.equal(dedupJson.reasons.already_rescanned_for_version, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Control 3 (negative): bad engine version, missing fixture, unknown flag, and missing provider token exit 2 (NOT_CHECKED)', () => {
    const cases = [
      [['--fixture', FIXTURE, '--engine-version', 'bad-sha', '--json'], {}],
      [['--fixture', path.join(ROOT, 'does-not-exist-fixture.json'), '--engine-version', ENGINE_VER, '--json'], {}],
      [['--fixture', FIXTURE, '--token', 'nope', '--engine-version', ENGINE_VER, '--json'], {}],
      [['--provider', 'github', '--repo', 'acme/widgets', '--engine-version', ENGINE_VER, '--json'], { GITHUB_TOKEN: '' }],
    ];
    for (const [args, env] of cases) {
      const res = runDryCli(args, env);
      assert.equal(res.status, 2, `expected exit 2 for ${args.join(' ')}`);
      const out = JSON.parse(res.stdout);
      assert.equal(out.status, 'NOT_CHECKED');
      assert.equal(out.launched, 0);
    }
  });
});

describe('[GT-F.224] ADR-026 Stage 3 GitHub open-PR discovery twin', () => {
  it('Control 4: valid 200 GitHub PR list normalizes to open-pr-heads.v1, hydrates gatetest, parses Link pagination, feeds sweep', async () => {
    let seenUrl = '';
    let seenInit = null;
    const rawPrs = [{
      number: 77, state: 'open', draft: false, auto_merge: { enabled_by: { login: 'bot' } },
      updated_at: '2026-12-01T12:00:00Z',
      head: { sha: SHA_A.toUpperCase(), ref: 'feature/retry' },
      base: { sha: SHA_B, ref: 'main', repo: { full_name: 'acme/widgets' } },
    }];
    const res = await fetchGithubOpenPrHeads({
      token: TEST_CRED, repository: 'acme/widgets', perPage: 25, page: 1, dnsAdapter: PUBLIC_DNS,
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return {
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === 'link' ? '<https://api.github.com/repos/acme/widgets/pulls?page=2>; rel="next"' : null) },
          json: async () => rawPrs,
        };
      },
      lookupLatestByRepoSha: async (repo, sha) => (repo === 'acme/widgets' && sha === SHA_A ? { event_id: EVT_1, status: 'error', scan_complete: false, rescan_reason: 'cut' } : null),
    });
    assert.deepEqual({ status: res.status, ok: res.ok, nextPage: res.nextPage, hasMore: res.hasMore }, { status: 'OK', ok: true, nextPage: 2, hasMore: true });
    assert.match(seenUrl, /^https:\/\/api\.github\.com\/repos\/acme\/widgets\/pulls\?/);
    assert.equal(seenInit.redirect, 'manual');
    assert.equal(seenInit.headers.Authorization, `Bearer ${TEST_CRED}`);
    assert.equal(seenInit.headers.Accept, 'application/vnd.github+json');
    assert.equal(seenInit.headers['X-GitHub-Api-Version'], '2022-11-28');
    const pr = res.pullRequests[0];
    assert.deepEqual(
      { number: pr.number, sha: pr.sha, headSha: pr.headSha, ref: pr.ref, head_ref: pr.head_ref, repo: pr.repository, evt: pr.gatetest.event_id },
      { number: 77, sha: SHA_A, headSha: SHA_A, ref: 'feature/retry', head_ref: 'refs/heads/feature/retry', repo: 'acme/widgets', evt: EVT_1 },
    );

    const sweep = await runEngineFixRescanSweep({
      repositories: ['acme/widgets'], targetEngineVersion: ENGINE_VER,
      env: { GATETEST_ENGINE_RESCAN: 'dry' }, fetchOpenHeads: async () => res,
    });
    assert.equal(sweep.eligibleCount, 1);
    assert.equal(sweep.launched, 0);
    assert.equal(sweep.scheduled[0].prNumber, 77);
  });

  it('Control 5 (negative): SSRF, insecure/credentialed URLs, redirects, 429/401/500, bad inputs, corrupt JSON all fail closed without token echo', async () => {
    let preflightCalls = 0;
    const countFetch = async () => { preflightCalls += 1; return { status: 200, json: async () => [] }; };
    const loopbackDns = { lookup: async () => [{ address: '127.0.0.1', family: 4 }] };

    const blocked = [
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', apiBaseUrl: 'http://api.github.com', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', apiBaseUrl: 'https://u:p@api.github.com', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', apiBaseUrl: 'https://evil.example', dnsAdapter: loopbackDns, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: '', repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
      await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'bad/repo/extra', dnsAdapter: PUBLIC_DNS, fetchImpl: countFetch }),
    ];
    assert.equal(preflightCalls, 0, 'blocked SSRF/invalid requests must never invoke fetch');
    assert.deepEqual([blocked[0].reason, blocked[1].reason, blocked[3].reason, blocked[4].reason], ['insecure_host_protocol', 'credentials_in_url', 'missing_discovery_config', 'invalid_repository']);
    assert.match(blocked[2].reason, /^ssrf_blocked:/);
    for (const b of blocked) { assert.equal(b.status, 'NOT_CHECKED'); assert.equal(b.ok, false); assert.deepEqual(b.pullRequests, []); assert.equal(JSON.stringify(b).includes(TEST_CRED), false); }

    const httpCases = [
      [{ status: 302, headers: { get: () => 'https://attacker.example/steal' }, json: async () => [] }, 'discovery_redirect_refused'],
      [{ status: 429, json: async () => ({ message: 'rate limit' }) }, 'rate_limited'],
      [{ status: 401, json: async () => ({ message: 'bad credentials' }) }, 'auth_rejected'],
      [{ status: 500, json: async () => ({ message: 'boom' }) }, 'http_500'],
      [{ status: 200, json: async () => ({ not: 'an-array' }) }, 'invalid_response'],
      [{ status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } }, 'invalid_response'],
    ];
    for (const [resp, expectedReason] of httpCases) {
      const out = await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: async () => resp });
      assert.deepEqual({ status: out.status, ok: out.ok, reason: out.reason, pullRequests: out.pullRequests }, { status: 'NOT_CHECKED', ok: false, reason: expectedReason, pullRequests: [] });
      assert.equal(JSON.stringify(out).includes(TEST_CRED), false);
    }

    const netErr = await fetchGithubOpenPrHeads({ token: TEST_CRED, repository: 'acme/widgets', dnsAdapter: PUBLIC_DNS, fetchImpl: async () => { throw new Error(`ECONNRESET ${TEST_CRED}`); } });
    assert.equal(netErr.status, 'NOT_CHECKED');
    assert.equal(netErr.reason, 'discovery_fetch_error');
    assert.equal(JSON.stringify(netErr).includes(TEST_CRED), false);
    assert.equal(parseGithubOpenPrsResponse({ bad: true }, { httpStatus: 200 }).reason, 'invalid_response');
  });
});
