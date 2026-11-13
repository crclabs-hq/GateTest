// =============================================================================
// verify-deploy — production must be running the commit we shipped
// =============================================================================
// From 2026-09-15 deploy-box.yml failed on every push ("[deploy] ERROR:
// unexpected uncommitted changes on the box"), production served 3884051c
// while main moved 35 commits on, and nothing said so. scripts/ops/
// verify-deploy.js is the one comparison both workflows now run; this file
// pins its verdicts and exit codes with a stubbed fetch and a stubbed git,
// and parses the two changed workflows as YAML so a bad indent cannot ship
// as a job GitHub silently ignores.
// =============================================================================

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const vd = require('../src/core/verify-deploy');
const { parseArgs, annotate } = require('../scripts/ops/verify-deploy');
const { compare, formatAge, fetchPlatformStatus, withinGrace, render, EXIT } = vd;

// The CLI hands verify() its parsed options plus deps; tests do the same.
const verify = (deps) => vd.verify(parseArgs(deps.argv), deps);

const DEPLOYED = '3884051c4cd3f83fef9242901f248dbc245e219f';
const EXPECTED = 'b444057a08ee6fe83099fd4d55345de836aecf2f';
const NOW = Date.parse('2026-09-16T06:00:00.000Z');

// A git stub: `answers` maps "cat-file -e X^{commit}" style joined args to
// either a string (stdout) or an Error (git exited non-zero).
function gitStub(answers) {
  const calls = [];
  const fn = (args) => {
    const key = args.join(' ');
    calls.push(key);
    for (const [pattern, value] of Object.entries(answers)) {
      if (key === pattern || key.startsWith(pattern)) {
        if (value instanceof Error) throw value;
        return value;
      }
    }
    throw new Error(`git stub: unexpected ${key}`);
  };
  fn.calls = calls;
  return fn;
}

const LAGGING_GIT = () => gitStub({
  [`cat-file -e ${DEPLOYED}^{commit}`]: '',
  [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: '',
  [`rev-list --count ${DEPLOYED}..${EXPECTED}`]: '35',
});

function fetchStub(status, body, { hang = false, throwErr = null } = {}) {
  return async (_url, init) => {
    if (throwErr) throw throwErr;
    if (hang) {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }
    return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
}

const LIVE_BODY = { product: 'gatetest', version: '1.61.1', commit: DEPLOYED, builtAt: '2026-09-15T15:40:40.865Z', healthy: true };

// ---------------------------------------------------------------------------
// compare()
// ---------------------------------------------------------------------------

test('compare: identical shas are in sync, exit 0, no git consulted', () => {
  const git = gitStub({});
  const r = compare({ deployed: EXPECTED, expected: EXPECTED, git });
  assert.equal(r.state, 'in-sync');
  assert.equal(r.exitCode, EXIT.IN_SYNC);
  assert.equal(r.behind, 0);
  assert.deepEqual(git.calls, []);
});

test('compare: a short sha prefix on either side is in sync', () => {
  const git = gitStub({});
  assert.equal(compare({ deployed: EXPECTED.slice(0, 8), expected: EXPECTED, git }).state, 'in-sync');
  assert.equal(compare({ deployed: EXPECTED, expected: EXPECTED.slice(0, 7), git }).state, 'in-sync');
  assert.equal(compare({ deployed: EXPECTED.toUpperCase(), expected: EXPECTED, git }).state, 'in-sync');
});

test('compare: an ancestor N commits back is lagging by N, exit 1', () => {
  const git = LAGGING_GIT();
  const r = compare({ deployed: DEPLOYED, expected: EXPECTED, git });
  assert.equal(r.state, 'lagging');
  assert.equal(r.behind, 35);
  assert.equal(r.exitCode, EXIT.LAGGING);
  assert.match(r.message, /behind main by 35 commits/);
  assert.ok(git.calls.some((c) => c === `rev-list --count ${DEPLOYED}..${EXPECTED}`), 'must count with git rev-list --count deployed..expected');
});

test('compare: singular "1 commit"', () => {
  const git = gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: '',
    [`rev-list --count ${DEPLOYED}..${EXPECTED}`]: '1',
  });
  assert.match(compare({ deployed: DEPLOYED, expected: EXPECTED, git }).message, /behind main by 1 commit —/);
});

test('compare: deployed sha not an ancestor → "not on main", exit 1, no count attempted', () => {
  const git = gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: new Error('exit 1'),
  });
  const r = compare({ deployed: DEPLOYED, expected: EXPECTED, git });
  assert.equal(r.state, 'not-on-main');
  assert.equal(r.behind, null);
  assert.equal(r.exitCode, EXIT.LAGGING);
  assert.match(r.message, /deployed commit \w+ is not on main/);
  assert.ok(!git.calls.some((c) => c.startsWith('rev-list')), 'no rev-list on a non-ancestor');
});

// 2026-10-26: main moved and deployed after the probe checked out its commit.
const MAIN_NOW = '0123456789abcdef0123456789abcdef01234567';
test('compare: production AHEAD of the checked-out commit and on origin/main → in sync, exit 0', () => {
  const git = gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: new Error('exit 1'),
    [`merge-base --is-ancestor ${EXPECTED} ${DEPLOYED}`]: '',
    ['fetch --quiet origin main']: '',
    ['rev-parse --verify --quiet origin/main']: MAIN_NOW,
    [`merge-base --is-ancestor ${DEPLOYED} ${MAIN_NOW}`]: '',
  });
  const r = compare({ deployed: DEPLOYED, expected: EXPECTED, git });
  assert.equal(r.state, 'in-sync');
  assert.equal(r.exitCode, EXIT.IN_SYNC);
  assert.match(r.message, /ahead of the checked-out \w+ and on origin\/main/);
});

test('control: production ahead of the checked-out commit but NOT on origin/main → not on main, exit 1', () => {
  const git = gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: new Error('exit 1'),
    [`merge-base --is-ancestor ${EXPECTED} ${DEPLOYED}`]: '',
    ['fetch --quiet origin main']: '',
    ['rev-parse --verify --quiet origin/main']: MAIN_NOW,
    [`merge-base --is-ancestor ${DEPLOYED} ${MAIN_NOW}`]: new Error('exit 1'),
  });
  const r = compare({ deployed: DEPLOYED, expected: EXPECTED, git });
  assert.equal(r.state, 'not-on-main');
  assert.equal(r.exitCode, EXIT.LAGGING);
  assert.match(r.message, /ahead of \w+ but not confirmed on main/);
});

test('control: ahead, but origin/main unreadable → not on main, never a silent pass', () => {
  const git = gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: new Error('exit 1'),
    [`merge-base --is-ancestor ${EXPECTED} ${DEPLOYED}`]: '',
    ['fetch --quiet origin main']: new Error('offline'),
    ['rev-parse --verify --quiet origin/main']: new Error('exit 1'),
  });
  const r = compare({ deployed: DEPLOYED, expected: EXPECTED, git });
  assert.equal(r.state, 'not-on-main');
  assert.match(r.message, /origin\/main unreadable/);
});

test('compare: deployed sha unknown to the repository → "not on main", exit 1', () => {
  const git = gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: new Error('fatal: Not a valid object name'),
  });
  const r = compare({ deployed: DEPLOYED, expected: EXPECTED, git });
  assert.equal(r.state, 'not-on-main');
  assert.equal(r.exitCode, EXIT.LAGGING);
  assert.match(r.message, /is not on main \(unknown to this repository\)/);
});

test('compare: rev-list unavailable still reports lagging (exit 1) with behind=null', () => {
  const git = gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: '',
    [`rev-list --count ${DEPLOYED}..${EXPECTED}`]: new Error('boom'),
  });
  const r = compare({ deployed: DEPLOYED, expected: EXPECTED, git });
  assert.equal(r.state, 'lagging');
  assert.equal(r.behind, null);
  assert.equal(r.exitCode, EXIT.LAGGING);
  assert.match(r.message, /commit count unavailable/);
});

// ---------------------------------------------------------------------------
// formatAge()
// ---------------------------------------------------------------------------

test('formatAge: missing or unparsable stamp is "unknown"', () => {
  assert.equal(formatAge(null, NOW), 'unknown');
  assert.equal(formatAge('', NOW), 'unknown');
  assert.equal(formatAge('not a date', NOW), 'unknown');
});

test('formatAge: minutes under an hour, hours under two days, days after', () => {
  const at = (ms) => new Date(NOW - ms).toISOString();
  assert.equal(formatAge(at(20_000), NOW), 'under a minute');
  assert.equal(formatAge(at(60_000), NOW), '1 minute');
  assert.equal(formatAge(at(45 * 60_000), NOW), '45 minutes');
  assert.equal(formatAge(at(90 * 60_000), NOW), '1.5 hours');
  assert.equal(formatAge('2026-09-15T15:40:40.865Z', NOW), '14.3 hours');
  assert.equal(formatAge(at(47 * 3_600_000), NOW), '47.0 hours');
  assert.equal(formatAge(at(48 * 3_600_000), NOW), '2.0 days');
  assert.equal(formatAge(at(10 * 86_400_000 + 12 * 3_600_000), NOW), '10.5 days');
});

test('formatAge: a stamp in the future says so instead of a negative age', () => {
  assert.match(formatAge(new Date(NOW + 60_000).toISOString(), NOW), /future/);
});

// ---------------------------------------------------------------------------
// fetchPlatformStatus() — every failure shape is "unreachable", every fetch
// carries an abort signal
// ---------------------------------------------------------------------------

test('fetchPlatformStatus: 200 JSON → ok with data; signal and no-cache header sent', async () => {
  let seenInit;
  const f = async (url, init) => {
    seenInit = init;
    assert.equal(url, 'https://example.test/api/platform-status');
    return { status: 200, text: async () => JSON.stringify(LIVE_BODY) };
  };
  const r = await fetchPlatformStatus(f, 'https://example.test/api/platform-status', 1000);
  assert.equal(r.ok, true);
  assert.equal(r.data.commit, DEPLOYED);
  assert.ok(seenInit.signal instanceof AbortSignal, 'fetch must carry an abort signal');
  assert.equal(seenInit.headers['cache-control'], 'no-cache');
});

test('fetchPlatformStatus: non-200, non-JSON, network error → not ok with a reason', async () => {
  assert.match((await fetchPlatformStatus(fetchStub(502, 'bad gateway'), 'u', 1000)).error, /HTTP 502/);
  assert.match((await fetchPlatformStatus(fetchStub(200, '<html>proxy</html>'), 'u', 1000)).error, /non-JSON/);
  assert.match((await fetchPlatformStatus(fetchStub(200, '"a string"'), 'u', 1000)).error, /not an object/);
  assert.match((await fetchPlatformStatus(fetchStub(0, '', { throwErr: new Error('ECONNREFUSED') }), 'u', 1000)).error, /ECONNREFUSED/);
});

test('fetchPlatformStatus: a hanging endpoint times out via the abort signal', async () => {
  const started = Date.now();
  const r = await fetchPlatformStatus(fetchStub(200, '', { hang: true }), 'u', 30);
  assert.equal(r.ok, false);
  assert.match(r.error, /timed out after 30ms/);
  // 20 s is over 600x the 30 ms deadline; the request never settles, so only "waited on it" can exceed it.
  assert.ok(Date.now() - started < 20_000, 'must not wait for the hung request');
});

// ---------------------------------------------------------------------------
// verify() — end to end with stubs; the exit codes the workflows key on
// ---------------------------------------------------------------------------

const baseDeps = (over = {}) => ({
  argv: ['--expect', EXPECTED, '--base', 'https://example.test'],
  env: {},
  fetchFn: fetchStub(200, LIVE_BODY),
  git: LAGGING_GIT(),
  now: NOW,
  ...over,
});

test('verify: lagging today — 35 commits, exit 1, age of the deployed build printed', async () => {
  const r = await verify(baseDeps());
  assert.equal(r.state, 'lagging');
  assert.equal(r.behind, 35);
  assert.equal(r.exitCode, 1);
  assert.equal(r.deployed, DEPLOYED);
  assert.equal(r.expected, EXPECTED);
  assert.equal(r.expectedSource, '--expect');
  assert.equal(r.version, '1.61.1');
  assert.equal(r.age, '14.3 hours');
  assert.equal(r.url, 'https://example.test/api/platform-status');
  const text = render(r);
  assert.match(text, /LAGGING/);
  assert.match(text, /14\.3 hours ago/);
  assert.match(text, /v1\.61\.1/);
});

test('verify: in sync — exit 0', async () => {
  const r = await verify(baseDeps({ argv: ['--expect', DEPLOYED, '--base', 'https://example.test'], git: gitStub({}) }));
  assert.equal(r.state, 'in-sync');
  assert.equal(r.exitCode, 0);
  assert.match(render(r), /IN SYNC/);
});

test('verify: unreachable — network error, HTTP 500, non-JSON, no commit stamp → exit 2', async () => {
  for (const fetchFn of [
    fetchStub(0, '', { throwErr: new Error('getaddrinfo ENOTFOUND') }),
    fetchStub(500, 'oops'),
    fetchStub(200, '<html>'),
    fetchStub(200, { ...LIVE_BODY, commit: 'unknown' }),
    fetchStub(200, { ...LIVE_BODY, commit: undefined }),
  ]) {
    const r = await verify(baseDeps({ fetchFn }));
    assert.equal(r.state, 'unreachable', r.message);
    assert.equal(r.exitCode, 2, r.message);
    assert.match(render(r), /UNREACHABLE/);
  }
});

test('verify: a timeout is unreachable (exit 2), and every fetch has one', async () => {
  const r = await verify(baseDeps({ argv: ['--expect', EXPECTED, '--base', 'https://example.test', '--timeout-ms', '30'], fetchFn: fetchStub(200, '', { hang: true }) }));
  assert.equal(r.exitCode, 2);
  assert.match(r.message, /timed out/);
  assert.ok(vd.DEFAULT_TIMEOUT_MS > 0 && vd.DEFAULT_TIMEOUT_MS <= 60_000, 'default timeout must exist and be bounded');
});

test('verify: expected commit falls back to GITHUB_SHA, then origin/main', async () => {
  const fromEnv = await verify(baseDeps({ argv: ['--base', 'https://example.test'], env: { GITHUB_SHA: EXPECTED } }));
  assert.equal(fromEnv.expected, EXPECTED);
  assert.equal(fromEnv.expectedSource, 'GITHUB_SHA');

  const git = gitStub({
    'fetch --quiet origin main': '',
    'rev-parse origin/main': EXPECTED,
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: '',
    [`rev-list --count ${DEPLOYED}..${EXPECTED}`]: '35',
  });
  const fromMain = await verify(baseDeps({ argv: ['--base', 'https://example.test'], git }));
  assert.equal(fromMain.expectedSource, 'origin/main');
  assert.equal(fromMain.behind, 35);
});

test('verify: no expected commit anywhere → exit 2 with instructions, never a false in-sync', async () => {
  const git = gitStub({ 'fetch --quiet origin main': new Error('no remote'), 'rev-parse origin/main': new Error('unknown revision') });
  const r = await verify(baseDeps({ argv: ['--base', 'https://example.test'], git }));
  assert.equal(r.exitCode, 2);
  assert.match(r.message, /--expect/);
});

test('verify: --grace-minutes tolerates a lag only while the expected commit is younger than the grace', async () => {
  const young = String(Math.floor((NOW - 5 * 60_000) / 1000));
  const old = String(Math.floor((NOW - 90 * 60_000) / 1000));
  const gitWith = (ct) => gitStub({
    [`cat-file -e ${DEPLOYED}^{commit}`]: '',
    [`merge-base --is-ancestor ${DEPLOYED} ${EXPECTED}`]: '',
    [`rev-list --count ${DEPLOYED}..${EXPECTED}`]: '35',
    [`show -s --format=%ct ${EXPECTED}`]: ct,
  });
  const argv = ['--expect', EXPECTED, '--base', 'https://example.test', '--grace-minutes', '30'];
  const inFlight = await verify(baseDeps({ argv, git: gitWith(young) }));
  assert.equal(inFlight.state, 'deploying');
  assert.equal(inFlight.exitCode, 0);
  assert.match(inFlight.message, /a deploy may still be running/);

  const stale = await verify(baseDeps({ argv, git: gitWith(old) }));
  assert.equal(stale.state, 'lagging');
  assert.equal(stale.exitCode, 1);

  // Without a grace the same young push is a lag: the deploy workflow runs
  // AFTER the deploy and must not excuse itself.
  const strict = await verify(baseDeps({ git: gitWith(young) }));
  assert.equal(strict.exitCode, 1);
  assert.equal(withinGrace({ expected: EXPECTED, graceMinutes: 0, git: gitWith(young), now: NOW }), false);
});

test('parseArgs: rejects unknown flags and bad numbers; --json/--out parsed', () => {
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseArgs(['--expect']), /needs a value/);
  assert.throws(() => parseArgs(['--grace-minutes', '-1']), /non-negative/);
  const o = parseArgs(['--expect', 'abc', '--json', '--out', 'x.json', '--grace-minutes', '30']);
  assert.equal(o.expect, 'abc');
  assert.equal(o.json, true);
  assert.equal(o.out, 'x.json');
  assert.equal(o.graceMinutes, 30);
});

// ---------------------------------------------------------------------------
// The site URL is imported, never a literal
// ---------------------------------------------------------------------------

test('verify-deploy reads the site origin from src/core/site-url.js and writes no gatetest literal', () => {
  const coreSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'verify-deploy.js'), 'utf8');
  const cliSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'ops', 'verify-deploy.js'), 'utf8');
  assert.match(coreSrc, /require\('\.\/site-url'\)/);
  assert.match(cliSrc, /require\('\.\.\/\.\.\/src\/core\/verify-deploy'\)/, 'the CLI is a thin wrapper over the core');
  assert.doesNotMatch(coreSrc, /gatetest\.(io|ai)/, 'no origin literal in the core');
  assert.doesNotMatch(cliSrc, /gatetest\.(io|ai)/, 'no origin literal in the CLI');
});

// ---------------------------------------------------------------------------
// The workflows parse as YAML and have the shape the alerting depends on
// ---------------------------------------------------------------------------

function loadYaml(rel) {
  // js-yaml ships transitively with eslint (root package-lock); resolve it
  // from this checkout's node_modules first, then wherever Node finds it.
  let yaml;
  try {
    yaml = require(path.join(ROOT, 'node_modules', 'js-yaml'));
  } catch {
    yaml = require('js-yaml');
  }
  return yaml.load(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

test('deploy-box.yml parses and has a verify job after deploy that always runs', () => {
  const wf = loadYaml('.github/workflows/deploy-box.yml');
  assert.ok(wf.jobs.deploy, 'deploy job');
  assert.ok(wf.jobs['poll-pull-deploy'], 'poll-pull-deploy job — the push-triggered replacement for the SSH attempt (box 161 closed port 22 2026-09-16)');
  assert.ok(wf.jobs.verify, 'verify job');
  const v = wf.jobs.verify;
  // `deploy` (workflow_dispatch) and `poll-pull-deploy` (push) are mutually
  // exclusive by their own job-level `if:` — verify waits on whichever ran.
  assert.deepEqual(v.needs, ['deploy', 'poll-pull-deploy']);
  assert.equal(String(v.if), 'always()');
  assert.equal(v.permissions.issues, 'write', 'needs issues: write to open/close the drift issue');
  assert.equal(v.permissions.contents, 'read');
  const steps = v.steps.map((s) => (s.run || '') + (s.with && s.with.script ? s.with.script : ''));
  const runStep = v.steps.find((s) => /verify-deploy\.js/.test(s.run || ''));
  assert.ok(runStep, 'a step runs scripts/ops/verify-deploy.js');
  assert.match(runStep.run, /--expect "\$GITHUB_SHA"/, 'compares against the commit this run is for');
  const checkout = v.steps.find((s) => /actions\/checkout@/.test(s.uses || ''));
  assert.equal(checkout.with['fetch-depth'], 0, 'full history for rev-list --count');
  const issueStep = v.steps.find((s) => /actions\/github-script@/.test(s.uses || ''));
  assert.ok(issueStep, 'github-script step manages the issue');
  assert.match(issueStep.with.script, /deploy-drift/);
  assert.match(issueStep.with.script, /Production is behind main by \$\{behind\} commit/);
  assert.match(issueStep.with.script, /cd \/opt\/gatetest && git status/, 'the box-side fix is spelled out');
  assert.match(issueStep.with.script, /state: 'closed'/, 'closes the issue when in sync');
  // Exactly one of `deploy` / `poll-pull-deploy` ever runs for a given
  // trigger — DEPLOY_REASON picks whichever one did.
  assert.match(issueStep.env.DEPLOY_REASON, /needs\.deploy\.outputs\.reason/);
  assert.match(issueStep.env.DEPLOY_REASON, /needs\.poll-pull-deploy\.outputs\.reason/);
  assert.ok(steps.some((s) => /exit "\$VERIFY_RC"/.test(s)), 'the job goes red on lag/unreachable');
});

test('deploy-box.yml: the deploy job exposes its failure reason and captures the [deploy] ERROR line', () => {
  const wf = loadYaml('.github/workflows/deploy-box.yml');
  const d = wf.jobs.deploy;
  assert.equal(d.outputs.reason, '${{ steps.outcome.outputs.reason }}');
  const ssh = d.steps.find((s) => s.id === 'ssh');
  assert.ok(ssh, 'the SSH step has id ssh');
  assert.match(ssh.run, /set -o pipefail/);
  assert.match(ssh.run, /2>&1 \| tee deploy\.log/, 'deploy output is captured to deploy.log');
  const outcome = d.steps.find((s) => s.id === 'outcome');
  assert.ok(outcome, 'an outcome step');
  assert.equal(String(outcome.if), 'always()');
  assert.match(outcome.run, /grep -m1 '\\\[deploy\\\] ERROR:' deploy\.log/);
  assert.match(outcome.run, /BOX_SSH_KEY \/ BOX_SSH_HOST are not set/);
  assert.ok(!d.steps.some((s) => s.name === 'Report production drift'), 'the old inline drift step is replaced by the verify job (one definition)');
});

test('readiness-probe.yml parses and fails on production drift against origin/main', () => {
  const wf = loadYaml('.github/workflows/readiness-probe.yml');
  assert.equal(wf.name, 'Readiness Probe (production)');
  const steps = wf.jobs.probe.steps;
  const checkout = steps.find((s) => /actions\/checkout@/.test(s.uses || ''));
  assert.equal(checkout.with['fetch-depth'], 0, 'full history so the lag can be counted');
  const drift = steps.find((s) => /verify-deploy\.js/.test(s.run || ''));
  assert.ok(drift, 'a step runs verify-deploy.js');
  assert.equal(String(drift.if), 'always()', 'drift is reported even when the probe already failed');
  assert.match(drift.run, /git rev-parse origin\/main/);
  assert.match(drift.run, /--expect "\$expected"/);
  assert.match(drift.run, /--grace-minutes \d+/, 'a deploy in flight is not a red probe');
  assert.match(drift.run, /--base "\$BASE_URL"/, 'the dispatch input goes through env, never interpolated into run');
  assert.ok(!('continue-on-error' in drift), 'drift must fail the probe');
  const probeIdx = steps.findIndex((s) => s.name === 'Probe production');
  assert.ok(steps.indexOf(drift) > probeIdx, 'runs after the main probe');
});

// issue #706 part 2 — the readiness probe reports a CRITICAL deploy/fresh to
// the same "Production deploy stalled" issue deploy-box.yml's poll job
// manages, so a box that stops deploying between pushes is still caught.
test('readiness-probe.yml reports deploy/fresh CRITICAL to the "Production deploy stalled" issue', () => {
  const wf = loadYaml('.github/workflows/readiness-probe.yml');
  assert.equal(wf.permissions.issues, 'write', 'needs issues: write to manage the stalled-deploy issue');
  const steps = wf.jobs.probe.steps;
  const report = steps.find((s) => /deploy-stalled-issue\.js/.test(s.run || ''));
  assert.ok(report, 'a step runs deploy-stalled-issue.js');
  assert.equal(String(report.if), 'always()', 'reported even when the probe or the drift check already failed');
  assert.match(report.run, /--state stalled/);
  assert.match(report.run, /--state resolved/);
  assert.match(report.run, /severity === 'critical'/, 'only CRITICAL deploy\\/fresh opens/updates the issue, not WARNING');
  assert.match(report.run, /--source "readiness-probe\.yml \(deploy\/fresh\)"/);
  assert.ok(!/\|\|\s*true\b/.test(report.run), 'no swallowed-error pattern (bash-safety pipe-true)');
});

// GT-1.2: the merge gate runs the suite under GITHUB_ACTIONS=true only, so the
// plain branch of annotate() is pinned here with an env this test builds itself.
test('annotate: with no GITHUB_ACTIONS in the env it prints nothing and writes nothing', () => {
  const os = require('node:os');
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-vd-annotate-')), 'out.txt');
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    annotate({ exitCode: EXIT.LAGGING, message: 'lagging by 3 commits' }, { GITHUB_OUTPUT: out });
  } finally { console.log = orig; }
  assert.deepEqual(logs, []);
  assert.equal(fs.existsSync(out), false, 'no $GITHUB_OUTPUT write outside Actions');
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
});

test('control: under GITHUB_ACTIONS it annotates the lag and writes the report fields', () => {
  const os = require('node:os');
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-vd-annotate-')), 'out.txt');
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    annotate({ exitCode: EXIT.LAGGING, message: 'lagging by 3 commits', state: 'lagging', behind: 3 }, { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: out });
  } finally { console.log = orig; }
  assert.match(logs.join('\n'), /::error title=Production is behind main::lagging by 3 commits/);
  assert.match(fs.readFileSync(out, 'utf8'), /^state=lagging$/m);
  fs.rmSync(path.dirname(out), { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// GT-F.22 — a shallow checkout must never read "not on main"
// Real repositories: an origin, a shallow clone of it, a full clone.
// ---------------------------------------------------------------------------

const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim();
}
const adapterFor = (cwd) => (args) => runGit(cwd, args);

function makeOrigin(commits) {
  const dir = makeTempDir('gt-f22-origin-');
  runGit(dir, ['init', '-q', '-b', 'main']);
  const shas = [];
  for (let i = 1; i <= commits; i++) {
    runGit(dir, ['commit', '-q', '--allow-empty', '-m', `c${i}`]);
    shas.push(runGit(dir, ['rev-parse', 'HEAD']));
  }
  return { dir, shas };
}

function cloneOf(origin, extra) {
  const clone = path.join(makeTempDir('gt-f22-clone-'), 'c');
  runGit(origin.dir, ['clone', '-q', ...extra, `file://${origin.dir}`, clone]);
  return clone;
}

test('GT-F.22 control: production is newer than a shallow checkout → never "not on main"', () => {
  const origin = makeOrigin(3);
  const clone = cloneOf(origin, ['--depth', '1']);
  runGit(origin.dir, ['commit', '-q', '--allow-empty', '-m', 'c4']);
  const prod = runGit(origin.dir, ['rev-parse', 'HEAD']);
  assert.equal(runGit(clone, ['rev-parse', '--is-shallow-repository']), 'true');
  assert.throws(() => runGit(clone, ['cat-file', '-e', `${prod}^{commit}`]), 'precondition: prod is unknown to the clone');
  const r = compare({ deployed: prod, expected: origin.shas[2], git: adapterFor(clone) });
  assert.doesNotMatch(r.message, /not on main/);
  assert.equal(r.state, 'in-sync', r.message);
});

test('control: an ancestor N commits back, seen from a shallow checkout, reads "behind main by N"', () => {
  const origin = makeOrigin(6);
  const clone = cloneOf(origin, ['--depth', '1']);
  const r = compare({ deployed: origin.shas[2], expected: origin.shas[5], git: adapterFor(clone) });
  assert.equal(r.state, 'lagging');
  assert.equal(r.behind, 3);
  assert.match(r.message, /behind main by 3 commits/);
});

test('control: a shallow checkout that cannot be deepened says "not checked", exit 2, never "not on main"', () => {
  const origin = makeOrigin(3);
  const clone = cloneOf(origin, ['--depth', '1']);
  runGit(clone, ['remote', 'set-url', 'origin', `file://${origin.dir}-gone`]);
  const r = compare({ deployed: origin.shas[0], expected: origin.shas[2], git: adapterFor(clone) });
  assert.equal(r.state, 'not-checked');
  assert.equal(r.exitCode, EXIT.UNREACHABLE);
  assert.match(r.message, /^not checked: commit \w+ is not in the local history \(shallow checkout\)/);
});

test('control: a commit on no branch, in a full history, still reads "not on main"', () => {
  const origin = makeOrigin(3);
  const clone = cloneOf(origin, []);
  runGit(clone, ['checkout', '-q', '--detach', origin.shas[0]]);
  runGit(clone, ['commit', '-q', '--allow-empty', '-m', 'orphan']);
  const orphan = runGit(clone, ['rev-parse', 'HEAD']);
  runGit(clone, ['checkout', '-q', 'main']);
  assert.equal(runGit(clone, ['rev-parse', '--is-shallow-repository']), 'false');
  const r = compare({ deployed: orphan, expected: origin.shas[2], git: adapterFor(clone) });
  assert.equal(r.state, 'not-on-main');
  assert.equal(r.exitCode, EXIT.LAGGING);
  assert.match(r.message, /is not on main/);
});
