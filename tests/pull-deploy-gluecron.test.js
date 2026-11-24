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

const GATE = 'CI — merge gate';
const run = (o) => ({ id: 'r1', name: GATE, head_sha: SHA_A, event: 'push', status: 'success', conclusion: 'success', html_url: 'https://gluecron.com/ccantynz/gatetest/actions/runs/r1', ...o }); // retired-ok: compatibility name

test('verdict: a run with status AND conclusion success on the sha is green', () => {
  const v = verdictFor({ workflow_runs: [run({})] }, SHA_A, GATE);
  assert.equal(v.verdict, 'green');
  assert.match(v.detail, /actions\/runs\/r1/);
});

test('verdict: a failed run is red; a later green run on the same sha wins', () => {
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'failure', conclusion: 'failure' })] }, SHA_A, GATE).verdict, 'red');
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'failure', conclusion: 'timeout' })] }, SHA_A, GATE).verdict, 'red');
  const both = [run({ id: 'r2' }), run({ status: 'failure', conclusion: 'failure' })];
  assert.equal(verdictFor({ workflow_runs: both }, SHA_A, GATE).verdict, 'green');
});

test('verdict: queued or running is pending, and pending outranks an earlier failure', () => {
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'queued', conclusion: null })] }, SHA_A, GATE).verdict, 'pending');
  const retry = [run({ id: 'r2', status: 'running', conclusion: null }), run({ status: 'failure', conclusion: 'failure' })];
  assert.equal(verdictFor({ workflow_runs: retry }, SHA_A, GATE).verdict, 'pending');
});

test('verdict: no run, another sha\'s run, a cancelled run and a "not needed" skip are none, never green', () => {
  assert.equal(verdictFor({ workflow_runs: [] }, SHA_A, GATE).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ head_sha: SHA_B })] }, SHA_A, GATE).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'cancelled', conclusion: 'superseded' })] }, SHA_A, GATE).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ status: 'failure', conclusion: 'runner_restarted' })] }, SHA_A, GATE).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({ conclusion: 'skipped' })] }, SHA_A, GATE).verdict, 'none');
});

test('verdict: an answer without workflow_runs is not "no runs" — it is unreadable (null, CLI exit 2)', () => {
  assert.equal(verdictFor({ error: 'Not Found' }, SHA_A, GATE), null);
  assert.equal(verdictFor(null, SHA_A, GATE), null);
  const r = spawnSync(process.execPath, [VERDICT_PATH, SHA_A, GATE], { input: '{"error":"Not Found"}', encoding: 'utf8' });
  assert.equal(r.status, 2);
  const ok = spawnSync(process.execPath, [VERDICT_PATH, SHA_A, GATE], { input: JSON.stringify({ workflow_runs: [run({})] }), encoding: 'utf8' });
  assert.equal(ok.status, 0);
  assert.match(ok.stdout, /^green /);
});

test('verdict: only the merge gate counts — other workflows on the same sha are ignored both ways', () => {
  const other = (o) => run({ id: 'o1', name: 'Blocking on Craig', ...o });
  // a red other workflow beside a green gate: green; beside no gate: none (not red)
  assert.equal(verdictFor({ workflow_runs: [other({ status: 'failure', conclusion: 'failure' }), run({})] }, SHA_A, GATE).verdict, 'green');
  assert.equal(verdictFor({ workflow_runs: [other({ status: 'failure', conclusion: 'failure' })] }, SHA_A, GATE).verdict, 'none');
  // a green other workflow with no gate run is NOT green
  assert.equal(verdictFor({ workflow_runs: [other({})] }, SHA_A, GATE).verdict, 'none');
  // a red gate beside a green other workflow is red
  assert.equal(verdictFor({ workflow_runs: [other({}), run({ status: 'failure', conclusion: 'failure' })] }, SHA_A, GATE).verdict, 'red');
  assert.equal(verdictFor({ workflow_runs: [] }, SHA_A, GATE).verdict, 'none');
  assert.equal(verdictFor({ workflow_runs: [run({})] }, SHA_A, ''), null, 'no gate name is unreadable, never "count everything"');
});

test('gate name comes from the workflow file (one definition), not a second typed copy', () => {
  const { nameFromYaml, gateNameFor } = require('../scripts/deploy/gluecron-ci-verdict.js'); // retired-ok: compatibility name
  assert.equal(nameFromYaml('name: "CI — merge gate"\r\non: push\n'), 'CI — merge gate');
  assert.equal(gateNameFor('CI — merge gate', SHA_A, ROOT), 'CI — merge gate', 'a non-file selector is the name');
  assert.equal(gateNameFor('ci.yml', SHA_A, ROOT), 'CI — merge gate', 'the real ci.yml in this checkout');
  assert.equal(gateNameFor('nope.yml', SHA_A, ROOT), null);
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
  fs.mkdirSync(path.join(box, '.gluecron', 'workflows'), { recursive: true }); // retired-ok: compatibility name
  fs.writeFileSync(path.join(box, '.gluecron', 'workflows', 'ci.yml'), `name: ${GATE}\non: push\n`); // retired-ok: compatibility name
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

const greenRun = (sha) => [{ id: 'g1', name: GATE, head_sha: sha, event: 'push', status: 'success', conclusion: 'success', html_url: 'https://gluecron.com/ccantynz/gatetest/actions/runs/g1' }]; // retired-ok: compatibility name

test('CONTROL: green merge gate on the new commit deploys exactly that commit; token travels on stdin, not argv', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: greenRun(b.after) });
    assert.equal(out.r.status, 0, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'deployed');
    assert.equal(out.stubRan, true);
    assert.match(out.stubRecord, new RegExp(`^PULL_DEPLOY_TARGET_COMMIT=${b.after}$`, 'm'));
    assert.match(out.curlArgv, new RegExp(`/api/v2/repos/ccantynz/gatetest/actions/runs\\?head_sha=${b.after}`));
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

// 2026-10-25: a commit waiting for CI says nothing about the failed deploy
// before it. Resetting the streak there hid a box stuck on an old build.
test('waiting-for-ci carries an open failure streak unchanged — it neither resets nor extends it', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    fs.writeFileSync(path.join(b.tmp, 'status.json'), `${JSON.stringify({
      at: '2026-10-25T06:43:26Z', before: 'x', after: 'x', result: 'failed', reason: 'deploy-on-box.sh exited 1 at step build',
      consecutiveFailures: 2, firstFailedAt: '2026-10-25T06:38:32Z', run: '', serving: SHA_A,
    })}\n`);
    const out = runDeploy(b, { runs: [{ ...greenRun(b.after)[0], status: 'running', conclusion: null }] });
    assert.equal(out.r.status, 0, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'waiting-for-ci');
    assert.equal(out.status.consecutiveFailures, 2);
    assert.equal(out.status.firstFailedAt, '2026-10-25T06:38:32Z');
    assert.equal(out.status.serving, SHA_A, 'still names what production was last verified serving');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('a rebuild of the checked-out commit is not re-gated but IS pinned to that commit', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    // The checkout already reached b.after through a gated deploy; its build
    // never landed (no marker), so this tick rebuilds.
    git(b.box, 'fetch', '-q', 'origin');
    git(b.box, 'reset', '-q', '--hard', 'origin/main');
    const out = runDeploy(b, { runs: [], extra: { PULL_DEPLOY_BUILT_COMMIT_FILE: path.join(b.tmp, 'no-build', 'GATETEST_BUILT_COMMIT') } });
    assert.equal(out.r.status, 0, out.r.stdout + out.r.stderr);
    assert.equal(out.curlArgv, null, 'the gate already passed this commit; it is not asked again');
    assert.match(out.stubRecord, new RegExp(`^PULL_DEPLOY_TARGET_COMMIT=${b.after}$`, 'm'), 'pinned: never whatever main moved to since');
    assert.match(out.stubRecord, /^ARGS=--force-build$/m);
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

test('other workflows on the same commit never decide: a red one does not block, a green one does not deploy', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const bocRed = { ...greenRun(b.after)[0], id: 'x1', name: 'Blocking on Craig', status: 'failure', conclusion: 'failure' };
    const ok = runDeploy(b, { runs: [bocRed, ...greenRun(b.after)] });
    assert.equal(ok.status.result, 'deployed', ok.r.stdout + ok.r.stderr);
    const b2 = makeBox();
    try {
      const bocGreen = { ...greenRun(b2.after)[0], id: 'x2', name: 'Blocking on Craig' };
      const no = runDeploy(b2, { runs: [bocGreen] });
      assert.equal(no.status.result, 'waiting-for-ci');
      assert.equal(no.stubRan, false);
    } finally { fs.rmSync(b2.tmp, { recursive: true, force: true }); }
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('PULL_DEPLOY_GLUECRON_WORKFLOW selects by run name too', { skip: SKIP_REAL_RUN }, () => { // retired-ok: compatibility name
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: [{ ...greenRun(b.after)[0], name: 'Other gate' }], extra: { PULL_DEPLOY_GLUECRON_WORKFLOW: 'Other gate' } }); // retired-ok: compatibility name
    assert.equal(out.status.result, 'deployed', out.r.stdout + out.r.stderr);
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

// ── ONE credential: the deploy token serves git AND the runs API ─────────────
// docs/deploy/PULL-DEPLOY.md "Deploying from Gluecron": the box holds a single
// read-only Gluecron deploy token in the token file. pull-deploy.sh sends it
// to the runs API (Gluecron PR #6842 accepts it there, read-only, own repo),
// and git fetch reads the SAME file through the credential helper the
// runbook's step 2 installs. Before 2026-10-22 the runbook needed a second
// credential (a PAT minted as a second Gluecron user) for the API call.

const DOC_TEXT = fs.readFileSync(path.join(ROOT, 'docs', 'deploy', 'PULL-DEPLOY.md'), 'utf8').replace(/\r\n/g, '\n');
const DEFAULT_TOKEN_FILE = '/etc/gatetest/gluecron-ci-read.token';

/** The runbook's numbered commands, as Craig copies them: `# N. ...` then the ssh line. */
function runbookSteps() {
  const sec = DOC_TEXT.slice(DOC_TEXT.indexOf('### The box-side switch'));
  const block = sec.slice(sec.indexOf('```bash\n') + 8, sec.indexOf('\n```', sec.indexOf('```bash\n') + 8));
  const steps = [];
  let cur = null;
  for (const line of block.split('\n')) {
    const head = line.match(/^# (\d+)\. /);
    if (head) { cur = { n: Number(head[1]), comment: line, cmd: '' }; steps.push(cur); continue; }
    if (!cur) continue;
    if (line.startsWith('#')) cur.comment += '\n' + line;
    else if (line.startsWith('ssh ')) cur.cmd = line;
  }
  return steps;
}

test('ONE credential: a read-only deploy token in the token file is the Bearer the runs API gets', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    fs.writeFileSync(b.tokenFile, 'gcdt_test_not_a_real_token\n', { mode: 0o600 }); // gluecron:allow-secret
    const out = runDeploy(b, { runs: greenRun(b.after) });
    assert.equal(out.r.status, 0, out.r.stdout + out.r.stderr);
    assert.equal(out.status.result, 'deployed');
    assert.match(out.curlStdin, /^header = "Authorization: Bearer gcdt_test_not_a_real_token"$/m); // gluecron:allow-secret
    assert.doesNotMatch(out.curlArgv, /gcdt_test_not_a_real_token/); // gluecron:allow-secret
    // The default token file is the one the runbook writes.
    assert.ok(SCRIPT_TEXT.includes(`PULL_DEPLOY_GLUECRON_TOKEN_FILE:-${DEFAULT_TOKEN_FILE}`));
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('HTTP 403 (a deploy token for a different repository) refuses and says so', { skip: SKIP_REAL_RUN }, () => {
  const b = makeBox();
  try {
    const out = runDeploy(b, { runs: greenRun(b.after), code: '403' });
    assert.equal(out.r.status, 1);
    assert.match(out.status.reason, /HTTP 403.*different repository/);
    assert.equal(out.stubRan, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('runbook: four numbered ssh commands (0-3), each saying what you should see; no secret in any command', () => {
  const steps = runbookSteps();
  assert.deepEqual(steps.map((s) => s.n), [0, 1, 2, 3]);
  for (const s of steps) {
    assert.match(s.cmd, /^ssh (-t )?jarvis /, `step ${s.n} is one ssh jarvis command`);
    assert.match(s.comment, /You should see/, `step ${s.n} says what you should see`);
    assert.doesNotMatch(s.cmd, /gc(dt|ft)_|glc_/, `step ${s.n} must not carry a token`);
  }
  // The token is pasted into a cat on the box, into the file the script reads.
  assert.match(steps[1].cmd, new RegExp(`cat > ${DEFAULT_TOKEN_FILE.replace(/\./g, '\\.')}`));
  // Gluecron-first: the steps never point at GitHub.
  assert.doesNotMatch(steps.map((s) => s.cmd).join('\n'), /github/i);
});

test('runbook step 2: the git credential helper answers git with the SAME token file (username deploy)', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const step2 = runbookSteps().find((s) => s.n === 2);
  const m = step2.cmd.match(/^ssh jarvis '([^']*)'$/);
  assert.ok(m, 'step 2 is single-quoted, so the local shell passes it through untouched');
  // Only the credential-helper part runs here; the rest needs the real box.
  const configPart = m[1].split(' && sudo git remote set-url ')[0];
  assert.match(configPart, /git config --replace-all credential\.https:\/\/gluecron\.com\.helper /);
  // A clean git environment: a CI runner may inject config through the
  // environment (GIT_CONFIG_PARAMETERS / GIT_CONFIG_COUNT, e.g. an empty
  // credential.helper that clears every helper), which the box does not.
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  Object.assign(gitEnv, { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cred-helper-'));
  try {
    const repo = path.join(tmp, 'repo');
    git(tmp, 'init', '-q', repo);
    const tokenFile = path.join(tmp, 'token');
    fs.writeFileSync(tokenFile, ' gcdt_test_not_a_real_token \n', { mode: 0o600 }); // gluecron:allow-secret
    const local = configPart
      .replace('cd /opt/gatetest', `cd '${repo}'`)
      .split(DEFAULT_TOKEN_FILE).join(tokenFile)
      .replace(/\bsudo /g, '');
    const set = spawnSync('bash', ['-c', local], { encoding: 'utf8', env: gitEnv });
    assert.equal(set.status, 0, set.stderr);
    const fill = spawnSync('git', ['credential', 'fill'], {
      cwd: repo,
      encoding: 'utf8',
      input: 'protocol=https\nhost=gluecron.com\npath=ccantynz/gatetest.git\n\n',
      env: gitEnv,
    });
    assert.equal(fill.status, 0, fill.stderr);
    assert.match(fill.stdout, /^username=deploy$/m);
    assert.match(fill.stdout, /^password=gcdt_test_not_a_real_token$/m); // gluecron:allow-secret
    // Another host is not answered by this helper.
    const other = spawnSync('git', ['credential', 'fill'], {
      cwd: repo,
      encoding: 'utf8',
      input: 'protocol=https\nhost=example.invalid\n\n',
      env: { ...gitEnv, GIT_ASKPASS: 'false', SSH_ASKPASS: 'false' },
    });
    assert.doesNotMatch(other.stdout, /gcdt_test_not_a_real_token/); // gluecron:allow-secret
    // Re-running step 2 replaces the helper instead of failing on a second value.
    const again = spawnSync('bash', ['-c', local], { encoding: 'utf8', env: gitEnv });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(git(repo, 'config', '--get-all', 'credential.https://gluecron.com.helper').split('\n').length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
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
