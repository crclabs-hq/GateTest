// =============================================================================
// pull-deploy.sh from a Gluecron origin (docs/deploy/PULL-DEPLOY.md
// "Deploying from Gluecron", docs/ops/off-github.md)
// =============================================================================
// GitHub Actions stopped running for this repo on 2026-10-08, so the box can
// be pointed at https://gluecron.com/ccantynz/gatetest instead. GitHub's main
// only ever holds commits whose required checks passed (branch protection);
// Gluecron's main gives the box no such guarantee, so on a Gluecron origin
// pull-deploy.sh asks Gluecron's runs API whether the merge gate succeeded on
// the exact commit, and deploys exactly that commit.
//
// The real script runs under bash against a throwaway origin, as in
// tests/pull-deploy.test.js. `curl` is replaced on PATH by a recorder that
// answers with a canned runs body, so every verdict path is exercised without
// a network. Each refusal has a control: the same setup with a green run
// deploys.
// =============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { verdictFor } = require('../scripts/deploy/gluecron-ci-verdict.js');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT, 'scripts', 'deploy', 'pull-deploy.sh');
const VERDICT_PATH = path.join(ROOT, 'scripts', 'deploy', 'gluecron-ci-verdict.js');
const SCRIPT_TEXT = fs.readFileSync(SCRIPT_PATH, 'utf8').replace(/\r\n/g, '\n');
const DEPLOY_ON_BOX = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-on-box.sh'), 'utf8').replace(/\r\n/g, '\n');
const HAVE_BASH = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;
const HAVE_FLOCK = HAVE_BASH && spawnSync('bash', ['-c', 'command -v flock'], { encoding: 'utf8' }).status === 0;
const SKIP_REAL_RUN = !HAVE_BASH ? 'bash not available' : (!HAVE_FLOCK ? 'flock not available (Linux/util-linux only)' : false);

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

// ── the verdict (pure) ───────────────────────────────────────────────────────

const run = (o) => ({ id: 'r1', head_sha: SHA_A, event: 'push', status: 'success', conclusion: 'success', html_url: 'https://gluecron.com/ccantynz/gatetest/actions/runs/r1', ...o });

test('verdict: a run with status AND conclusion success on the sha is green', () => {
  const v = verdictFor({ workflow_runs: [run({})] }, SHA_A);
  assert.equal(v.verdict, 'green');
  assert.match(v.detail, /actions\/runs\/r1/);
});

test('verdict: a failed run is red; a later green run on the same sha wins', () => {
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'failure', conclusion: 'failure' })] }, SHA_A).verdict, 'red');
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'failure', conclusion: 'timeout' })] }, SHA_A).verdict, 'red');
  const both = [run({ id: 'r2' }), run({ status: 'failure', conclusion: 'failure' })];
  assert.equal(verdictFor({ workflow_runs: both }, SHA_A).verdict, 'green');
});

test('verdict: queued or running is pending, and pending outranks an earlier failure', () => {
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'queued', conclusion: null })] }, SHA_A).verdict, 'pending');
  const retry = [run({ id: 'r2', status: 'running', conclusion: null }), run({ status: 'failure', conclusion: 'failure' })];
  assert.equal(verdictFor({ workflow_runs: retry }, SHA_A).verdict, 'pending');
});

test('verdict: no run, another sha\'s run, a cancelled run and a "not needed" skip are none, never green', () => {
  assert.equal(verdictFor({ workflow_runs: [] }, SHA_A).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ head_sha: SHA_B })] }, SHA_A).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'cancelled', conclusion: 'superseded' })] }, SHA_A).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'failure', conclusion: 'runner_restarted' })] }, SHA_A).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ conclusion: 'skipped' })] }, SHA_A).verdict, 'none');
});

test('verdict: an answer without workflow_runs is not "no runs" — it is unreadable (null, CLI exit 2)', () => {
  assert.equal(verdictFor({ error: 'Not Found' }, SHA_A), null);
  assert.equal(verdictFor(null, SHA_A), null);
  const r = spawnSync(process.execPath, [VERDICT_PATH, SHA_A], { input: '{"error":"Not Found"}', encoding: 'utf8' });
  assert.equal(r.status, 2);
  const ok = spawnSync(process.execPath, [VERDICT_PATH, SHA_A], { input: JSON.stringify({ workflow_runs: [run({})] }), encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^green /);
});

// ── the shell helpers, extracted from the script itself ─────────────────────

function shellFn(name) {
  const m = SCRIPT_TEXT.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
  assert.ok(m, `pull-deploy.sh must define ${name}()`);
  return m[0];
}
function callFn(names, call) {
  const src = names.map(shellFn).join('\n') + '\n' + call;
  const r = spawnSync('bash', ['-c', src], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('allowlist: exactly the GitHub repo (two remote forms) and the Gluecron repo', () => {
  const m = SCRIPT_TEXT.match(/DEFAULT_EXPECTED_ORIGINS='([^']*)'/);
  assert.ok(m);
  assert.deepEqual(m[1].split('\n'), [
    'https://github.com/crclabs-hq/GateTest',
    'git@github.com:crclabs-hq/GateTest.git',
    'https://gluecron.com/ccantynz/gatetest',
  ]);
});

test('normalize_origin: a deploy-token URL is the same repository as the bare URL; GitHub forms unchanged', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const n = (u) => callFn(['normalize_origin'], `normalize_origin '${u}'`);
  assert.equal(n('https://deploy:gcdt_x@gluecron.com/ccantynz/gatetest.git'), 'https://gluecron.com/ccantynz/gatetest'); // gluecron:allow-secret
  assert.equal(n('https://gluecron.com/ccantynz/gatetest'), 'https://gluecron.com/ccantynz/gatetest');
  assert.equal(n('git@github.com:crclabs-hq/GateTest.git'), 'https://github.com/crclabs-hq/GateTest');
  assert.equal(n('https://github.com/crclabs-hq/GateTest.git'), 'https://github.com/crclabs-hq/GateTest');
  // A look-alike host stays a different repository.
  assert.equal(n('https://gluecron.com.evil.example/ccantynz/gatetest'), 'https://gluecron.com.evil.example/ccantynz/gatetest');
});

test('redact_urls masks credentials; ci_source_for picks gluecron only for gluecron.com', { skip: !HAVE_BASH && 'bash not available' }, () => {
  assert.equal(callFn(['redact_urls'], `redact_urls "got 'https://deploy:gcdt_secret@gluecron.com/x/y.git'"`), "got 'https://***@gluecron.com/x/y.git'"); // gluecron:allow-secret
  assert.equal(callFn(['ci_source_for'], 'ci_source_for https://gluecron.com/ccantynz/gatetest'), 'gluecron');
  assert.equal(callFn(['ci_source_for'], 'ci_source_for https://github.com/crclabs-hq/GateTest'), 'github');
  assert.equal(callFn(['ci_source_for'], 'ci_source_for https://gluecron.com.evil.example/x'), 'github');
});

// ── real runs ────────────────────────────────────────────────────────────────

const STUB = `#!/usr/bin/env bash
set -euo pipefail
{
  echo "PULL_DEPLOY_TARGET_COMMIT=\${PULL_DEPLOY_TARGET_COMMIT:-<unset>}"
  echo "ARGS=$*"
} > "\${STUB_RECORD_FILE:?}"
git fetch origin main
git reset --hard "\${PULL_DEPLOY_TARGET_COMMIT:-origin/main}"
`;

// curl stand-in: records argv and stdin (the -K config), writes the canned
// body to the -o file, prints the canned HTTP code.
const FAKE_CURL = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_CURL_DIR/argv"
cat > "$FAKE_CURL_DIR/stdin"
if [ -n "\${FAKE_CURL_EXIT:-}" ]; then exit "\${FAKE_CURL_EXIT}"; fi
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift; fi
  shift
done
cp "$FAKE_CURL_DIR/body.json" "$out"
printf '%s' "\${FAKE_CURL_CODE:-200}"
`;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function makeBox() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pull-gluecron-'));
  const origin = path.join(tmp, 'origin.git');
  const box = path.join(tmp, 'box');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, box);
  git(box, 'config', 'user.email', 't@example.invalid');
  git(box, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(box, 'scripts', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(box, 'app.txt'), 'v1\n');
  fs.writeFileSync(path.join(box, 'scripts', 'deploy', 'deploy-on-box.sh'), STUB);
  // The box runs ITS OWN copy of the verdict helper, as on the real box.
  fs.copyFileSync(VERDICT_PATH, path.join(box, 'scripts', 'deploy', 'gluecron-ci-verdict.js'));
  git(box, 'add', '-A');
  git(box, 'commit', '-q', '-m', 'v1');
  git(box, 'push', '-q', 'origin', 'main');
  const up = path.join(tmp, 'up');
  git(tmp, 'clone', '-q', origin, up);
  git(up, 'config', 'user.email', 't@example.invalid');
  git(up, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(up, 'app.txt'), 'v2\n');
  git(up, 'add', '-A');
  git(up, 'commit', '-q', '-m', 'v2');
  git(up, 'push', '-q', 'origin', 'main');
  const after = git(up, 'rev-parse', 'HEAD');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'curl'), FAKE_CURL, { mode: 0o755 });
  const tokenFile = path.join(tmp, 'gluecron.token');
  fs.writeFileSync(tokenFile, 'glc_test_not_a_real_token\n', { mode: 0o600 }); // gluecron:allow-secret
  return { tmp, box, after, bin, tokenFile, originUrl: git(box, 'remote', 'get-url', 'origin') };
}

function runDeploy(b, { runs, rawBody, code = '200', extra = {} } = {}) {
  fs.writeFileSync(
    path.join(b.tmp, 'body.json'),
    rawBody !== undefined ? rawBody : JSON.stringify(runs ? { total_count: runs.length, workflow_runs: runs } : {}),
  );
  const env = {
    ...process.env,
    PATH: `${b.bin}${path.delimiter}${process.env.PATH}`,
    GATETEST_APP_DIR: b.box,
    PULL_DEPLOY_STATUS_FILE: path.join(b.tmp, 'status.json'),
    PULL_DEPLOY_LOCK: path.join(b.tmp, 'pull-deploy.lock'),
    PULL_DEPLOY_EXPECTED_ORIGIN: b.originUrl,
    PULL_DEPLOY_CI_SOURCE: 'gluecron',
    PULL_DEPLOY_GLUECRON_TOKEN_FILE: b.tokenFile,
    PULL_DEPLOY_INPLACE: '1',
    STUB_RECORD_FILE: path.join(b.tmp, 'stub-record.txt'),
    FAKE_CURL_DIR: b.tmp,
    FAKE_CURL_CODE: code,
    ...extra,
  };
  const r = spawnSync('bash', [SCRIPT_PATH], { cwd: b.box, encoding: 'utf8', env });
  const statusRaw = fs.existsSync(env.PULL_DEPLOY_STATUS_FILE) ? fs.readFileSync(env.PULL_DEPLOY_STATUS_FILE, 'utf8').trim().split('\n').pop() : '{}';
  return {
    r,
    status: JSON.parse(statusRaw),
    stubRan: fs.existsSync(env.STUB_RECORD_FILE),
    stubRecord: fs.existsSync(env.STUB_RECORD_FILE) ? fs.readFileSync(env.STUB_RECORD_FILE, 'utf8') : '',
    curlArgv: fs.existsSync(path.join(b.tmp, 'argv')) ? fs.readFileSync(path.join(b.tmp, 'argv'), 'utf8') : null,
    curlStdin: fs.existsSync(path.join(b.tmp, 'stdin')) ? fs.readFileSync(path.join(b.tmp, 'stdin'), 'utf8') : null,
  };
}

const greenRun = (sha) => [{ id: 'g1', head_sha: sha, event: 'push', status: 'success', conclusion: 'success', html_url: 'https://gluecron.com/ccantynz/gatetest/actions/runs/g1' }];

test('CONTROL: green merge gate on the new commit deploys exactly that commit; token travels on stdin, not argv', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: greenRun(b.after) });
    assert.equal(out.r.status, 0, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'deployed');
    assert.equal(out.stubRan, true);
    assert.match(out.stubRecord, new RegExp(`^PULL_DEPLOY_TARGET_COMMIT=${b.after}$`, 'm'));
    assert.match(out.curlArgv, new RegExp(`/api/v2/repos/ccantynz/gatetest/actions/workflows/ci\\.yml/runs\\?head_sha=${b.after}`));
    assert.doesNotMatch(out.curlArgv, /glc_test_not_a_real_token/, 'the token must never be on curl\'s command line'); // gluecron:allow-secret
    assert.match(out.curlStdin, /Authorization: Bearer glc_test_not_a_real_token/); // gluecron:allow-secret
    assert.equal(git(b.box, 'rev-parse', 'HEAD'), b.after);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('a failed merge gate refuses: status "failed" naming the run, exit 1, deploy never runs', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: [{ ...greenRun(b.after)[0], status: 'failure', conclusion: 'failure' }] });
    assert.equal(out.r.status, 1, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'failed');
    assert.match(out.status.reason, /Gluecron CI \(ci\.yml\) failed on .*actions\/runs\/g1/);
    assert.equal(out.stubRan, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('a running merge gate waits: status "waiting-for-ci", exit 0, deploy never runs', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: [{ ...greenRun(b.after)[0], status: 'running', conclusion: null }] });
    assert.equal(out.r.status, 0, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'waiting-for-ci');
    assert.equal(out.status.consecutiveFailures, 0);
    assert.equal(out.stubRan, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('no verdict past the wait limit is a failure, not an endless quiet wait', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: [], extra: { PULL_DEPLOY_CI_MAX_WAIT_MIN: '-1' } });
    assert.equal(out.r.status, 1, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'failed');
    assert.match(out.status.reason, /no successful Gluecron CI run/);
    assert.equal(out.stubRan, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('a green run for a DIFFERENT commit does not deploy this one', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: greenRun(SHA_B) });
    assert.equal(out.status.result, 'waiting-for-ci');
    assert.equal(out.stubRan, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('no token file refuses before calling the API; HTTP 404 refuses naming the token', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const missing = runDeploy(b, { runs: greenRun(b.after), extra: { PULL_DEPLOY_GLUECRON_TOKEN_FILE: path.join(b.tmp, 'absent') } });
    assert.equal(missing.r.status, 1);
    assert.match(missing.status.reason, /needs a read token/);
    assert.equal(missing.curlArgv, null, 'curl must not be called without a token');
    assert.equal(missing.stubRan, false);
    const notFound = runDeploy(b, { runs: greenRun(b.after), code: '404' });
    assert.equal(notFound.r.status, 1);
    assert.match(notFound.status.reason, /HTTP 404.*cannot read the repository/);
    assert.equal(notFound.stubRan, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('curl exiting nonzero (network down) fails CLOSED with the status file written, deploy never runs', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: greenRun(b.after), extra: { FAKE_CURL_EXIT: '7' } });
    assert.equal(out.r.status, 1, out.r.stdout + out.r.stderr);
    // The #706 class: a refusal that dies without writing status looks like
    // a quiet box — the status file must carry the failure.
    assert.equal(out.status.result, 'failed');
    assert.match(out.status.reason, /unreachable/);
    assert.equal(out.stubRan, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('an HTTP 200 whose body is not a runs list fails CLOSED, never reads as "no runs yet"', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { rawBody: '{"error":"shape changed"}' });
    assert.equal(out.r.status, 1, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'failed');
    assert.equal(out.stubRan, false);
    // The control that matters: waiting-for-ci (exit 0) would be the
    // fail-open misread of an unparseable body.
    assert.notEqual(out.status.result, 'waiting-for-ci');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('GitHub mode is unchanged: no CI call, no pinned commit', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: [], extra: { PULL_DEPLOY_CI_SOURCE: 'github' } });
    assert.equal(out.r.status, 0, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'deployed');
    assert.equal(out.curlArgv, null);
    assert.match(out.stubRecord, /^PULL_DEPLOY_TARGET_COMMIT=<unset>$/m);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('a credential in the origin URL never reaches the status file', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    git(b.box, 'remote', 'set-url', 'origin', 'https://deploy:gcdt_leak_me@gluecron.example.invalid/x/y.git'); // gluecron:allow-secret
    const out = runDeploy(b, { runs: [], extra: { PULL_DEPLOY_EXPECTED_ORIGIN: 'https://gluecron.com/ccantynz/gatetest' } });
    assert.equal(out.status.result, 'failed');
    assert.match(out.status.reason, /origin remote is not the expected/);
    assert.doesNotMatch(JSON.stringify(out.status) + out.r.stderr, /gcdt_leak_me/); // gluecron:allow-secret
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

// ── deploy-on-box.sh honours the pin ─────────────────────────────────────────

function runSyncPhase(box, env) {
  const mark = '# --- end of sync phase ---';
  const idx = DEPLOY_ON_BOX.indexOf(mark);
  assert.ok(idx > 0);
  return spawnSync('bash', ['-s'], { input: DEPLOY_ON_BOX.slice(0, idx), cwd: box, encoding: 'utf8', env: { ...process.env, GATETEST_APP_DIR: box, ...env } });
}

test('deploy-on-box.sh: PULL_DEPLOY_TARGET_COMMIT deploys that commit even when main moved on; a commit not on main exits 14', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pin-'));
  try {
    const origin = path.join(tmp, 'origin.git');
    const box = path.join(tmp, 'box');
    const up = path.join(tmp, 'up');
    git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
    git(tmp, 'clone', '-q', origin, up);
    git(up, 'config', 'user.email', 't@example.invalid');
    git(up, 'config', 'user.name', 't');
    const commit = (v) => { fs.writeFileSync(path.join(up, 'app.txt'), `${v}\n`); git(up, 'add', '-A'); git(up, 'commit', '-q', '-m', v); return git(up, 'rev-parse', 'HEAD'); };
    commit('v1');
    git(up, 'push', '-q', 'origin', 'main');
    git(tmp, 'clone', '-q', origin, box);
    const checked = commit('v2');
    commit('v3');
    git(up, 'push', '-q', 'origin', 'main');

    const pinned = runSyncPhase(box, { PULL_DEPLOY_TARGET_COMMIT: checked });
    assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
    assert.equal(git(box, 'rev-parse', 'HEAD'), checked, 'the checked commit, not the newer main tip');

    const stray = runSyncPhase(box, { PULL_DEPLOY_TARGET_COMMIT: SHA_B });
    assert.equal(stray.status, 14, stray.stdout + stray.stderr);
    assert.match(stray.stderr, /not on origin\/main/);

    const unpinned = runSyncPhase(box, {});
    assert.equal(unpinned.status, 0, unpinned.stdout + unpinned.stderr);
    assert.equal(git(box, 'rev-parse', 'HEAD'), git(up, 'rev-parse', 'HEAD'), 'unset = origin/main, as before');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
