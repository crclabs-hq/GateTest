// =============================================================================
// pull-deploy.sh — the box deploys itself; nothing inbound (docs/deploy/PULL-DEPLOY.md)
// =============================================================================
// Box 161 closed public SSH (port 22) on 2026-09-16, so deploy-box.yml can no
// longer SSH a deploy onto the box. pull-deploy.sh replaces that: a systemd
// timer on the box runs it every 5 minutes, and it deploys itself from
// origin/main when it has moved.
//
// Run for real under bash against a throwaway origin + box repo — same
// pattern as tests/deploy-recover.test.js. The real deploy script builds the
// website, so origin/main here carries a STUB scripts/deploy/deploy-on-box.sh
// that records its invocation instead.
//
// Box 161 hosts other products, so "whoever can push to main is root on the
// box" is the threat this script defends against: it refuses to run anything
// piped from git unless (a) `origin` is the expected repository and (b)
// origin/main is a fast-forward of what is already deployed. Both guards get
// their own control pair below.
// =============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(ROOT, 'scripts', 'deploy', 'pull-deploy.sh');
const bashCheck = spawnSync('bash', ['--version'], { encoding: 'utf8' });
const HAVE_BASH = bashCheck.status === 0;
// flock (util-linux) is what pull-deploy.sh uses to serialize ticks — real on
// every Linux box and on GitHub's ubuntu-latest runners, but absent from Git
// for Windows, which this repo is also authored and tested on. Skip with a
// reason rather than pass vacuously: without flock, `flock -n 200` itself
// fails with "command not found", which pull-deploy.sh's `if ! flock -n 200`
// guard cannot tell apart from a real held lock — every test would silently
// exercise the wrong branch instead of the deploy path it is supposed to.
const flockCheck = HAVE_BASH ? spawnSync('bash', ['-c', 'command -v flock'], { encoding: 'utf8' }) : { status: 1 };
const HAVE_FLOCK = flockCheck.status === 0;
const SKIP_REAL_RUN = !HAVE_BASH ? 'bash not available' : (!HAVE_FLOCK ? 'flock not available (Linux/util-linux only — this box cannot exercise the real deploy path)' : false);

const NEW_STUB = `#!/usr/bin/env bash
set -euo pipefail
: "\${STUB_RECORD_FILE:?STUB_RECORD_FILE not set}"
{
  echo "GATETEST_APP_DIR=\${GATETEST_APP_DIR:-}"
  echo "DEPLOY_RECOVER=\${DEPLOY_RECOVER:-<unset>}"
  echo "ARGS=$*"
} > "$STUB_RECORD_FILE"
if [ "\${STUB_EXIT:-0}" != "0" ]; then
  exit "\${STUB_EXIT}"
fi
git fetch origin main
git reset --hard origin/main
exit 0
`;

const OLD_STUB = `#!/usr/bin/env bash
# The box's OWN stale copy — pull-deploy.sh must never run this one. If it
# ever does, the marker file below proves it.
echo "OLD STUB RAN — pull-deploy used the box's stale copy, not origin/main" > "\${OLD_STUB_MARKER:?}"
exit 42
`;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * origin (bare) at v1 with OLD_STUB, box cloned from it (so the box's own
 * on-disk copy of deploy-on-box.sh is OLD_STUB). Returns paths + helpers;
 * `advance()` pushes v2 with NEW_STUB onto origin so the box is one commit
 * behind with a fast-forward available.
 */
function makeBoxAtV1() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pull-deploy-'));
  const origin = path.join(tmp, 'origin.git');
  const box = path.join(tmp, 'box');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, box);
  git(box, 'config', 'user.email', 't@example.invalid');
  git(box, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(box, 'scripts', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(box, 'app.txt'), 'v1\n');
  fs.writeFileSync(path.join(box, 'scripts', 'deploy', 'deploy-on-box.sh'), OLD_STUB);
  git(box, 'add', '-A');
  git(box, 'commit', '-q', '-m', 'v1');
  git(box, 'push', '-q', 'origin', 'main');
  const originUrl = git(box, 'remote', 'get-url', 'origin');
  return { tmp, box, origin, originUrl };
}

/** Push a v2 commit onto origin: app.txt changes, deploy-on-box.sh becomes NEW_STUB. Fast-forward from v1. */
function advanceOriginLinear(tmp, origin) {
  const up = path.join(tmp, 'up-linear');
  git(tmp, 'clone', '-q', origin, up);
  git(up, 'config', 'user.email', 't@example.invalid');
  git(up, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(up, 'scripts', 'deploy'), { recursive: true });
  fs.writeFileSync(path.join(up, 'app.txt'), 'v2\n');
  fs.writeFileSync(path.join(up, 'scripts', 'deploy', 'deploy-on-box.sh'), NEW_STUB);
  git(up, 'add', '-A');
  git(up, 'commit', '-q', '-m', 'v2');
  git(up, 'push', '-q', 'origin', 'main');
  return git(up, 'rev-parse', 'HEAD');
}

/** Rewrite origin's history so the box's v1 is NOT an ancestor of the new tip (force-push simulation). */
function rewriteOriginHistory(tmp, origin) {
  const up = path.join(tmp, 'up-rewrite');
  git(tmp, 'clone', '-q', origin, up);
  git(up, 'config', 'user.email', 't@example.invalid');
  git(up, 'config', 'user.name', 't');
  // Amending the sole (root) commit produces an unrelated SHA — no ancestry
  // link to the box's v1, exactly like a force-pushed / rebased main.
  fs.writeFileSync(path.join(up, 'app.txt'), 'v1-rewritten\n');
  git(up, 'add', '-A');
  git(up, 'commit', '-q', '--amend', '-m', 'v1 rewritten (force-push simulation)');
  git(up, 'push', '-q', '--force', 'origin', 'main');
  return git(up, 'rev-parse', 'HEAD');
}

function envFor(box, tmp, extra) {
  const statusFile = path.join(tmp, 'status.json');
  const lockFile = path.join(tmp, 'pull-deploy.lock');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  return {
    env: {
      ...process.env,
      GATETEST_APP_DIR: box,
      PULL_DEPLOY_STATUS_FILE: statusFile,
      PULL_DEPLOY_LOCK: lockFile,
      ...extra,
    },
    statusFile,
    lockFile,
  };
}

function run(box, tmp, extra = {}) {
  const { env, statusFile, lockFile } = envFor(box, tmp, extra);
  const r = spawnSync('bash', [SCRIPT_PATH], { cwd: box, encoding: 'utf8', env });
  return { r, statusFile, lockFile };
}

// The status file is one JSON object per line, written fresh each tick — but
// pull-deploy-onfailure.sh appends rather than replaces, so a killed run
// between two ordinary ticks can leave more than one line behind. Read the
// LAST non-empty line only, same as pull-deploy-status.js and pull-deploy.sh's
// own `tail -n1` — parsing the whole file broke on exactly that appended shape
// ("Unexpected non-whitespace character after JSON at position ... line 2").
function readStatus(statusFile) {
  const raw = fs.readFileSync(statusFile, 'utf8');
  const lastLine = raw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  return JSON.parse(lastLine);
}

// "up-to-date" needs the build ON DISK and the commit a deploy verified
// SERVING to be the target, not just the checkout (2026-10-25). These two
// helpers stand the box up in that state: a build marked with `sha` (outside
// the repo, through PULL_DEPLOY_BUILT_COMMIT_FILE) and a previous status line
// saying a deploy verified `sha` serving.
function markBuilt(tmp, sha) {
  const dir = path.join(tmp, 'build');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'BUILD_ID'), 'test-build\n');
  const marker = path.join(dir, 'GATETEST_BUILT_COMMIT');
  fs.writeFileSync(marker, `${sha}\n`);
  return marker;
}
function seedStatus(tmp, fields) {
  const line = {
    at: '2026-10-25T06:00:00Z', before: '', after: '', result: 'deployed', reason: '',
    consecutiveFailures: 0, firstFailedAt: '', run: '', ...fields,
  };
  fs.writeFileSync(path.join(tmp, 'status.json'), `${JSON.stringify(line)}\n`);
}

// ── up to date: one fetch, no build ─────────────────────────────────────────

test('up to date: no deploy runs, exits 0, status "up-to-date"', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, originUrl } = makeBoxAtV1();
  try {
    const recordFile = path.join(tmp, 'stub-record.txt');
    // The box's build is of HEAD and a deploy verified HEAD serving.
    const head = git(box, 'rev-parse', 'HEAD');
    seedStatus(tmp, { after: head, serving: head });
    const { r, statusFile } = run(box, tmp, {
      PULL_DEPLOY_EXPECTED_ORIGIN: originUrl,
      STUB_RECORD_FILE: recordFile,
      PULL_DEPLOY_BUILT_COMMIT_FILE: markBuilt(tmp, head),
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /up to date at/);
    assert.equal(fs.existsSync(recordFile), false, 'the stub must never run when already up to date');
    const status = readStatus(statusFile);
    assert.equal(status.result, 'up-to-date');
    assert.equal(status.built, head);
    assert.equal(status.serving, head);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// deploy-on-box.sh's own build dirties exactly these tracked files on every
// real deploy (SELF_DIRTIED in that script) — confirmed on box 161 after the
// 2026-09-19 15:02Z DEPLOY_RECOVER=1 recovery deploy. pull-deploy.sh's
// up-to-date fast path must judge "up to date" purely by comparing commits
// (HEAD vs origin/main), never by working-tree cleanliness — that judgement
// belongs to deploy-on-box.sh's own SELF_DIRTIED guard, which only runs when
// there is actually something to deploy.
const SELF_DIRTIED_FILES = [
  'package-lock.json',
  'website/app/data/build-info.json',
  'website/app/data/changelog.json',
  'website/package-lock.json',
];

test('up to date with the deploy script\'s own dirty files present (build-info.json, changelog.json, package-lock.json x2): still "up-to-date", no deploy run', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, originUrl } = makeBoxAtV1();
  try {
    for (const rel of SELF_DIRTIED_FILES) {
      const abs = path.join(box, ...rel.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'committed placeholder\n');
    }
    git(box, 'add', '-A');
    git(box, 'commit', '-q', '-m', 'track the self-dirtied files');
    git(box, 'push', '-q', 'origin', 'main');
    // Now dirty them exactly the way a real deploy just did — uncommitted,
    // origin/main NOT advanced any further.
    for (const rel of SELF_DIRTIED_FILES) {
      fs.writeFileSync(path.join(box, ...rel.split('/')), `stamped by a deploy, ${Date.now()}\n`);
    }
    const dirty = git(box, 'status', '--porcelain');
    assert.notEqual(dirty, '', 'the self-dirtied files must actually be dirty for this test to mean anything');

    const recordFile = path.join(tmp, 'stub-record.txt');
    // The box's build is of HEAD and a deploy verified HEAD serving.
    const head = git(box, 'rev-parse', 'HEAD');
    seedStatus(tmp, { after: head, serving: head });
    const { r, statusFile } = run(box, tmp, {
      PULL_DEPLOY_EXPECTED_ORIGIN: originUrl,
      STUB_RECORD_FILE: recordFile,
      PULL_DEPLOY_BUILT_COMMIT_FILE: markBuilt(tmp, head),
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /up to date at/);
    assert.equal(fs.existsSync(recordFile), false, 'a dirty SELF_DIRTIED tree must never be treated as "not up to date"');
    assert.equal(readStatus(statusFile).result, 'up-to-date');
    // The dirty files are untouched — pull-deploy's fast path must not reset or clean anything.
    assert.notEqual(git(box, 'status', '--porcelain'), '', 'the up-to-date path must not touch the working tree');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ── up to date but UNBUILT: not "nothing to do" (#723) ─────────────────────

test('up to date but no production build on disk: runs origin\'s deploy script with --force-build, status "deployed", reason names the missing build', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    // Box already at origin's tip (so BEFORE == AFTER) with NEW_STUB as the
    // deploy script on origin/main — exactly the 2026-09-23 box: checkout
    // current, .next gone.
    const tip = advanceOriginLinear(tmp, origin);
    git(box, 'fetch', '-q', 'origin');
    git(box, 'reset', '-q', '--hard', 'origin/main');
    assert.equal(git(box, 'rev-parse', 'HEAD'), tip);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const missingMarker = path.join(tmp, 'build', 'GATETEST_BUILT_COMMIT'); // never created
    seedStatus(tmp, { after: tip, serving: tip });
    const { r, statusFile } = run(box, tmp, {
      PULL_DEPLOY_EXPECTED_ORIGIN: originUrl,
      STUB_RECORD_FILE: recordFile,
      PULL_DEPLOY_BUILT_COMMIT_FILE: missingMarker,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /build on disk is missing or unmarked .* rebuilding/);
    assert.equal(fs.existsSync(recordFile), true, 'the deploy script must run when the box is current but unbuilt');
    const record = fs.readFileSync(recordFile, 'utf8');
    assert.match(record, /^ARGS=--force-build$/m, 'the deploy script must be told to build despite BEFORE == AFTER');
    const status = readStatus(statusFile);
    assert.equal(status.result, 'deployed');
    assert.match(status.reason, /^rebuilt: the checkout is at .* but the build on disk is missing or unmarked/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ── origin ahead: deploys from ORIGIN's copy, never the box's stale one ─────

test('origin ahead: runs the script from origin (not the box\'s stale copy) exactly once, status "deployed", DEPLOY_RECOVER never set', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    const newTip = advanceOriginLinear(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const oldMarker = path.join(tmp, 'old-stub-marker.txt');
    const { r, statusFile } = run(box, tmp, {
      PULL_DEPLOY_EXPECTED_ORIGIN: originUrl,
      STUB_RECORD_FILE: recordFile,
      OLD_STUB_MARKER: oldMarker,
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(oldMarker), false, 'the box\'s own stale deploy-on-box.sh must never run');
    assert.equal(fs.existsSync(recordFile), true, 'origin\'s stub must have run exactly once');
    const record = fs.readFileSync(recordFile, 'utf8');
    assert.match(record, new RegExp(`GATETEST_APP_DIR=${box.replace(/\\/g, '\\\\')}`));
    assert.match(record, /DEPLOY_RECOVER=(<unset>|0)$/m, 'pull-deploy.sh must never set DEPLOY_RECOVER');
    assert.doesNotMatch(record, /DEPLOY_RECOVER=1/);
    const status = readStatus(statusFile);
    assert.equal(status.result, 'deployed');
    assert.equal(status.after, newTip);
    assert.equal(git(box, 'rev-parse', 'HEAD'), newTip, 'the box must end on the new origin/main tip');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ── the deploy script's own failure propagates ──────────────────────────────

test('stub exits 3: pull-deploy exits 3, status "failed"', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    advanceOriginLinear(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const { r, statusFile } = run(box, tmp, {
      PULL_DEPLOY_EXPECTED_ORIGIN: originUrl,
      STUB_RECORD_FILE: recordFile,
      STUB_EXIT: '3',
    });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.equal(fs.existsSync(recordFile), true, 'the stub must still have run and recorded its invocation');
    const status = readStatus(statusFile);
    assert.equal(status.result, 'failed');
    assert.match(status.reason, /exited 3/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ── lock held: two ticks must never overlap ─────────────────────────────────

test('lock held: exits 0 without running', { skip: SKIP_REAL_RUN }, async () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  let holder;
  try {
    advanceOriginLinear(tmp, origin);
    const lockFile = path.join(tmp, 'pull-deploy.lock');
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    holder = spawn('bash', ['-c', `exec 200>"${lockFile}"; flock 200; sleep 5`], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, 400)); // let the holder acquire the lock
    const recordFile = path.join(tmp, 'stub-record.txt');
    const r = spawnSync('bash', [SCRIPT_PATH], {
      cwd: box,
      encoding: 'utf8',
      env: {
        ...process.env,
        GATETEST_APP_DIR: box,
        PULL_DEPLOY_STATUS_FILE: path.join(tmp, 'status.json'),
        PULL_DEPLOY_LOCK: lockFile,
        PULL_DEPLOY_EXPECTED_ORIGIN: originUrl,
        STUB_RECORD_FILE: recordFile,
      },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /holds the lock/);
    assert.equal(fs.existsSync(recordFile), false, 'the deploy must never run while another tick holds the lock');
  } finally {
    if (holder) holder.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── provenance (a): origin must be the expected repository ─────────────────
// Box 161 hosts other products — "whoever can push to main is root on the
// box" is the threat. A control pair: the wrong origin must refuse before
// ever touching the network; the right one (even a throwaway test repo, via
// the override env the test uses) must proceed normally.

test('POSITIVE CONTROL: an origin remote that is not the expected repository refuses before fetching, status "failed"', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const { tmp, box, origin } = makeBoxAtV1();
  try {
    advanceOriginLinear(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    // No PULL_DEPLOY_EXPECTED_ORIGIN override: the box's origin is a throwaway
    // filesystem path, which never matches the built-in GateTest github.com URLs.
    const { r, statusFile } = run(box, tmp, { STUB_RECORD_FILE: recordFile });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /origin remote is not the expected/);
    assert.equal(fs.existsSync(recordFile), false, 'must refuse before ever running anything from the remote');
    const status = readStatus(statusFile);
    assert.equal(status.result, 'failed');
    assert.match(status.reason, /origin remote is not the expected/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('negative control: the expected origin (via the override the test uses) proceeds normally', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    advanceOriginLinear(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const { r, statusFile } = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, STUB_RECORD_FILE: recordFile });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(recordFile), true);
    assert.equal(readStatus(statusFile).result, 'deployed');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ── provenance (b): origin/main must be a fast-forward of the deployed commit ──
// A force-pushed or rewritten main must never be deployed silently — this is
// the box-side backstop behind branch protection (no force-push, four
// required checks), not a substitute for it.

test('POSITIVE CONTROL: a rewritten (non-fast-forward) origin/main refuses, status "failed", stub never runs', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    rewriteOriginHistory(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const { r, statusFile } = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, STUB_RECORD_FILE: recordFile });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /origin\/main is not a fast-forward of the deployed commit/);
    assert.equal(fs.existsSync(recordFile), false, 'must refuse before ever running the deploy script');
    const status = readStatus(statusFile);
    assert.equal(status.result, 'failed');
    assert.match(status.reason, /not a fast-forward/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('negative control: a genuine fast-forward (linear history) proceeds — same case as "origin ahead" above', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    const newTip = advanceOriginLinear(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const { r, statusFile } = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, STUB_RECORD_FILE: recordFile });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.existsSync(recordFile), true);
    const status = readStatus(statusFile);
    assert.equal(status.result, 'deployed');
    assert.equal(status.after, newTip);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ── static checks ────────────────────────────────────────────────────────────

test('gatetest-pull-deploy.service is Type=oneshot with an explicit TimeoutStartSec', () => {
  const unit = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'systemd', 'gatetest-pull-deploy.service'), 'utf8');
  assert.match(unit, /^Type=oneshot$/m);
  assert.match(unit, /^TimeoutStartSec=\d+$/m);
  assert.match(unit, /^ExecStart=.*pull-deploy\.sh$/m);
});

test('gatetest-pull-deploy.timer declares OnUnitActiveSec and points at the service', () => {
  const timer = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'systemd', 'gatetest-pull-deploy.timer'), 'utf8');
  assert.match(timer, /^OnUnitActiveSec=\d+(s|min|h)?$/m);
  assert.match(timer, /^Unit=gatetest-pull-deploy\.service$/m);
  assert.match(timer, /^Persistent=true$/m);
});

test('install-pull-deploy.sh refuses to run when not root', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-fakeid-'));
  try {
    const idPath = path.join(tmp, 'id');
    fs.writeFileSync(idPath, '#!/bin/bash\necho 1000\n');
    fs.chmodSync(idPath, 0o755);
    const installer = path.join(ROOT, 'scripts', 'deploy', 'install-pull-deploy.sh');
    const r = spawnSync('bash', [installer], {
      encoding: 'utf8',
      env: { ...process.env, PATH: [tmp, process.env.PATH].join(path.delimiter) },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /must run as root/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('deploy-box.yml classifies an unreachable box as "box unreachable over SSH", not a deploy-on-box.sh failure', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy-box.yml'), 'utf8');
  assert.match(wf, /ssh: connect to host\|Connection timed out\|Connection refused/);
  assert.match(wf, /box unreachable over SSH \(port 22 is closed by design since 2026-09-16\)/);
  assert.match(wf, /docs\/deploy\/PULL-DEPLOY\.md/);
});

test('deploy-box.yml only attempts the SSH deploy on workflow_dispatch, and polls for push', () => {
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy-box.yml'), 'utf8');
  const deployJob = wf.slice(wf.indexOf('\n  deploy:'), wf.indexOf('\n  poll-pull-deploy:'));
  assert.match(deployJob, /if: github\.event_name == 'workflow_dispatch'/);
  const pollJob = wf.slice(wf.indexOf('\n  poll-pull-deploy:'), wf.indexOf('\n  verify:'));
  assert.match(pollJob, /if: github\.event_name == 'push'/);
  assert.match(pollJob, /scripts\/ops\/verify-deploy\.js/);
  assert.match(pollJob, /within 15 min/);
});

// Production froze at one commit for ten hours on 2026-09-22/23: the box ran
// a deploy script whose only non-flag path was blue/green, which aborts when
// the templated unit or the active-port file is absent. A deploy script must
// never turn "not yet installed" into "never deploys again" — it says why and
// restarts in place instead. Static assertions: the real path needs flock and
// a Linux box (see SKIP_REAL_RUN above); CI runs the real tests.
const fallbackSrc = fs.readFileSync(SCRIPT_PATH, 'utf8').replace(/\r\n/g, '\n');

test('pull-deploy.sh falls back to in-place when blue/green is not installed: checks for the templated unit', () => {
  assert.match(fallbackSrc, /systemctl cat "\$\{PULL_DEPLOY_UNIT_TEMPLATE:-gatetest-web@\}\.service"/);
  assert.match(fallbackSrc, /blue\/green not installed on this box/);
});

test('pull-deploy.sh falls back to in-place when blue/green is not installed: checks for the active-port file', () => {
  assert.match(fallbackSrc, /PULL_DEPLOY_ACTIVE_PORT_FILE:-\/var\/lib\/gatetest\/pull-deploy-active-port/);
  assert.match(fallbackSrc, /no active-port file/);
});

test('pull-deploy.sh: every fallback branch selects the same in-place restart PULL_DEPLOY_INPLACE=1 selects', () => {
  const inPlaceAssignments = (fallbackSrc.match(/RESTART_MODE="in-place"/g) || []).length;
  assert.equal(inPlaceAssignments, 3, 'flag, missing template, missing active-port file');
  // `env <pin>` carries PULL_DEPLOY_TARGET_COMMIT on a Gluecron origin and is
  // empty on GitHub (tests/pull-deploy-gluecron.test.js).
  assert.match(fallbackSrc, /if \[ "\$RESTART_MODE" = "in-place" \]; then\n\s*git show origin\/main:scripts\/deploy\/deploy-on-box\.sh \| env \$\{DEPLOY_PIN_ENV\[@\]\+"\$\{DEPLOY_PIN_ENV\[@\]\}"\} GATETEST_APP_DIR="\$APP_DIR" PULL_DEPLOY_INPLACE=1 bash -s/);
});

test('pull-deploy.sh: blue/green is still the default when nothing is missing', () => {
  assert.match(fallbackSrc, /RESTART_MODE="blue-green"\n/);
  assert.match(fallbackSrc, /GATETEST_RESTART_CMD="\$APP_DIR\/scripts\/deploy\/blue-green-restart\.sh"/);
});

// ── issue #706 part 3: consecutiveFailures / firstFailedAt, named fetch failures, OnFailure ──

test('a failed git fetch is named from its own stderr, status "failed", consecutiveFailures starts at 1', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    // Corrupt origin so `git fetch` genuinely fails on the network step —
    // the origin URL itself still matches PULL_DEPLOY_EXPECTED_ORIGIN, so
    // provenance check (a) passes and this exercises the fetch, not that.
    fs.rmSync(origin, { recursive: true, force: true });
    const { r, statusFile } = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /git fetch failed:/);
    const status = readStatus(statusFile);
    assert.equal(status.result, 'failed');
    assert.match(status.reason, /^git fetch failed: /);
    assert.equal(status.consecutiveFailures, 1);
    assert.notEqual(status.firstFailedAt, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('consecutiveFailures increments across ticks, firstFailedAt stays fixed, and a later success resets both', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    // Before the trouble: HEAD built and verified serving.
    const head = git(box, 'rev-parse', 'HEAD');
    seedStatus(tmp, { after: head, serving: head });
    fs.rmSync(origin, { recursive: true, force: true });

    const first = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl });
    assert.notEqual(first.r.status, 0);
    const s1 = readStatus(first.statusFile);
    assert.equal(s1.consecutiveFailures, 1);
    assert.notEqual(s1.firstFailedAt, '');

    const second = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl });
    assert.notEqual(second.r.status, 0);
    const s2 = readStatus(second.statusFile);
    assert.equal(s2.consecutiveFailures, 2);
    assert.equal(s2.firstFailedAt, s1.firstFailedAt, 'firstFailedAt must not move while the streak continues');
    assert.equal(s2.serving, head, 'a failed tick still names what production was last verified serving');

    // Recreate origin as a bare clone of the box's own (unchanged) HEAD, so
    // the next tick's fetch succeeds and there is genuinely nothing to
    // deploy — the success path that must reset both fields.
    git(tmp, 'clone', '-q', '--bare', box, origin);
    // HEAD's build is on disk and the carried "serving" says HEAD, so
    // "nothing to deploy" is genuinely nothing to do (an unbuilt or
    // unverified box would rebuild instead — the 2026-10-25 tests below).
    const third = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, PULL_DEPLOY_BUILT_COMMIT_FILE: markBuilt(tmp, head) });
    assert.equal(third.r.status, 0, third.r.stdout + third.r.stderr);
    const s3 = readStatus(third.statusFile);
    assert.equal(s3.result, 'up-to-date');
    assert.equal(s3.consecutiveFailures, 0);
    assert.equal(s3.firstFailedAt, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('pull-deploy.sh reads the LAST line of a multi-line status file (as an OnFailure append leaves it) to continue the failure streak', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    fs.rmSync(origin, { recursive: true, force: true });
    const { env, statusFile } = envFor(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl });
    // Simulate pull-deploy-onfailure.sh having appended a SECOND line onto
    // an older, otherwise-unrelated first line — the shape a killed run
    // between two ordinary ticks leaves behind.
    fs.mkdirSync(path.dirname(statusFile), { recursive: true });
    const oldLine = JSON.stringify({ at: '2020-01-01T00:00:00Z', before: 'x', after: 'x', result: 'up-to-date', reason: '', consecutiveFailures: 0, firstFailedAt: '' });
    const appendedFailure = JSON.stringify({ at: '2026-09-23T02:00:00Z', before: '', after: '', result: 'failed', reason: 'killed', consecutiveFailures: null, firstFailedAt: '2026-09-23T02:00:00Z' });
    fs.writeFileSync(statusFile, oldLine + '\n' + appendedFailure + '\n');

    const r = spawnSync('bash', [SCRIPT_PATH], { cwd: box, encoding: 'utf8', env });
    assert.notEqual(r.status, 0);
    const status = readStatus(statusFile);
    assert.equal(status.result, 'failed');
    // Must have continued the streak the LAST line recorded (consecutiveFailures
    // going to 2, firstFailedAt fixed at the appended line's timestamp) — not
    // the FIRST line's "up-to-date", which `head -n1` would have read.
    assert.equal(status.consecutiveFailures, 2);
    assert.equal(status.firstFailedAt, '2026-09-23T02:00:00Z');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('gatetest-pull-deploy.service declares OnFailure pointing at the onfailure unit', () => {
  const unit = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'systemd', 'gatetest-pull-deploy.service'), 'utf8');
  assert.match(unit, /^OnFailure=gatetest-pull-deploy-onfailure\.service$/m);
});

test('gatetest-pull-deploy-onfailure.service is a tiny oneshot that runs the onfailure script', () => {
  const unit = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'systemd', 'gatetest-pull-deploy-onfailure.service'), 'utf8');
  assert.match(unit, /^Type=oneshot$/m);
  assert.match(unit, /pull-deploy-onfailure\.sh$/m);
});

// ── OnFailure must only speak for a run that did not speak for itself ───────
// 2026-09-30, box 161: every tick refused with "origin/main is not a
// fast-forward" and recorded it through fail()/write_status — then systemd ran
// the OnFailure unit (it fires on ANY non-zero exit) and the script appended a
// "killed" line on top, so the last line, the one every reader shows, named the
// wrong cause for three days. The script now compares the failed unit's systemd
// InvocationID with the "run" pull-deploy.sh wrote. `systemctl` is faked on
// PATH (the real one has no unit to show on a test machine, and Windows has none).
const ONFAILURE_PATH = path.join(ROOT, 'scripts', 'deploy', 'pull-deploy-onfailure.sh');
const FAKE_SYSTEMCTL = `#!/usr/bin/env bash
# fake: systemctl show -p PROPERTY --value UNIT
case "\${3:-}" in
  InvocationID) printf '%s\\n' "\${FAKE_INVOCATION_ID:-}" ;;
  Result) printf '%s\\n' "\${FAKE_RESULT:-}" ;;
esac
`;

function fakeSystemctlDir(tmp) {
  const dir = path.join(tmp, 'fakebin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'systemctl'), FAKE_SYSTEMCTL, { mode: 0o755 });
  return dir;
}

/** Run the OnFailure script as systemd would, with the failed unit reporting `invocationId` / `result`. */
function runOnFailure(tmp, statusFile, { invocationId = '', result = '' } = {}) {
  const binDir = fakeSystemctlDir(tmp);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const env = { ...process.env, PULL_DEPLOY_STATUS_FILE: statusFile, FAKE_INVOCATION_ID: invocationId, FAKE_RESULT: result };
  env[pathKey] = binDir + path.delimiter + (process.env[pathKey] || '');
  return spawnSync('bash', [ONFAILURE_PATH], { encoding: 'utf8', env });
}

const olderRunLine = (run) => JSON.stringify({
  at: '2026-01-01T00:00:00Z', before: 'a', after: 'a', result: 'up-to-date', reason: '',
  consecutiveFailures: 0, firstFailedAt: '', run,
});

function lastLineOf(statusFile) {
  const lines = fs.readFileSync(statusFile, 'utf8').split('\n').filter((l) => l.trim());
  return { lines, last: JSON.parse(lines[lines.length - 1]) };
}

test('pull-deploy.sh and pull-deploy-onfailure.sh pass `bash -n`', { skip: !HAVE_BASH && 'bash not available' }, () => {
  for (const script of [SCRIPT_PATH, ONFAILURE_PATH]) {
    const r = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${path.basename(script)}: ${r.stderr}`);
  }
});

test('POSITIVE CONTROL: an ordinary failure (not a fast-forward) followed by the OnFailure script leaves that reason as the last line', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    const deployedSha = git(box, 'rev-parse', 'HEAD');
    rewriteOriginHistory(tmp, origin);
    const { r, statusFile } = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, INVOCATION_ID: 'inv-nff-0001' });
    assert.notEqual(r.status, 0);
    const before = fs.readFileSync(statusFile, 'utf8');
    // systemd now runs OnFailure= for the unit that just exited non-zero.
    const of = runOnFailure(tmp, statusFile, { invocationId: 'inv-nff-0001', result: 'exit-code' });
    assert.equal(of.status, 0, of.stdout + of.stderr);
    assert.equal(fs.readFileSync(statusFile, 'utf8'), before, 'the run recorded itself: OnFailure must not touch the file');
    const { lines, last } = lastLineOf(statusFile);
    assert.equal(lines.length, 1);
    assert.equal(last.result, 'failed');
    assert.equal(last.run, 'inv-nff-0001');
    assert.match(last.reason, /not a fast-forward/);
    assert.doesNotMatch(last.reason, /killed/);
    // Actionable: names the deployed sha, says it is not on origin/main, points at recovery.
    assert.ok(last.reason.includes(deployedSha.slice(0, 12)), `reason must name the deployed sha ${deployedSha.slice(0, 12)}: ${last.reason}`);
    assert.match(last.reason, /is not on origin\/main/);
    assert.match(last.reason, /DEPLOY_RECOVER=1/);
    assert.match(last.reason, /PULL-DEPLOY\.md/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the not-fast-forward refusal never resets the box: HEAD is where it was and the stub never ran', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    const deployedSha = git(box, 'rev-parse', 'HEAD');
    rewriteOriginHistory(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const { r } = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, STUB_RECORD_FILE: recordFile });
    assert.notEqual(r.status, 0);
    assert.equal(git(box, 'rev-parse', 'HEAD'), deployedSha);
    assert.equal(fs.existsSync(recordFile), false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('pull-deploy.sh writes the systemd invocation id as "run" (empty outside systemd)', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    advanceOriginLinear(tmp, origin);
    const recordFile = path.join(tmp, 'stub-record.txt');
    const extra = { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, STUB_RECORD_FILE: recordFile };
    const under = run(box, tmp, { ...extra, INVOCATION_ID: 'abc123-DEF-456' });
    assert.equal(under.r.status, 0, under.r.stdout + under.r.stderr);
    assert.equal(readStatus(under.statusFile).run, 'abc123-DEF-456');
    const { env } = envFor(box, tmp, extra);
    delete env.INVOCATION_ID;
    const manual = spawnSync('bash', [SCRIPT_PATH], { cwd: box, encoding: 'utf8', env });
    assert.equal(manual.status, 0, manual.stdout + manual.stderr);
    assert.equal(readStatus(under.statusFile).run, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('OnFailure leaves the file untouched when the last line carries the failed unit\'s invocation id (no flock needed)', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    const recorded = JSON.stringify({ at: '2026-09-30T00:00:00Z', before: 'x', after: 'y', result: 'failed', reason: 'origin/main is not a fast-forward of the deployed commit x', consecutiveFailures: 3, firstFailedAt: '2026-09-27T00:00:00Z', run: 'same-run-id' }) + '\n';
    fs.writeFileSync(statusFile, olderRunLine('older') + '\n' + recorded);
    const before = fs.readFileSync(statusFile, 'utf8');
    const r = runOnFailure(tmp, statusFile, { invocationId: 'same-run-id', result: 'exit-code' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(statusFile, 'utf8'), before);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a run killed before it wrote (last line belongs to an OLDER run) still gets the killed record appended', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    fs.writeFileSync(statusFile, olderRunLine('older-run') + '\n');
    const r = runOnFailure(tmp, statusFile, { invocationId: 'killed-run', result: 'timeout' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { lines, last } = lastLineOf(statusFile);
    assert.equal(lines.length, 2, 'must APPEND a second line, never overwrite the first');
    assert.equal(last.result, 'failed');
    assert.equal(last.run, 'killed-run');
    assert.match(last.reason, /killed before it could record its own status/);
    assert.match(last.reason, /Result=timeout/);
    // A second OnFailure for the same invocation finds it already recorded.
    const again = runOnFailure(tmp, statusFile, { invocationId: 'killed-run', result: 'timeout' });
    assert.equal(again.status, 0);
    assert.equal(lastLineOf(statusFile).lines.length, 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('OnFailure on a run that exited non-zero without writing says "exited non-zero", not "killed"; an old line without "run" counts as an older run', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    fs.writeFileSync(
      statusFile,
      JSON.stringify({ at: '2026-01-01T00:00:00Z', before: 'a', after: 'a', result: 'up-to-date', reason: '' }) + '\n',
    );
    const r = runOnFailure(tmp, statusFile, { invocationId: 'run-x', result: 'exit-code' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { lines, last } = lastLineOf(statusFile);
    assert.equal(lines.length, 2);
    assert.match(last.reason, /exited non-zero before it could record its own status/);
    assert.doesNotMatch(last.reason, /was killed/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('OnFailure with no systemd evidence appends an honest "could not tell" record instead of guessing a cause', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    fs.writeFileSync(statusFile, olderRunLine('older-run') + '\n');
    const r = runOnFailure(tmp, statusFile, { invocationId: '' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { lines, last } = lastLineOf(statusFile);
    assert.equal(lines.length, 2);
    assert.equal(last.result, 'failed');
    assert.match(last.reason, /could not tell whether that run recorded its own status/);
    assert.doesNotMatch(last.reason, /was killed/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('install-pull-deploy.sh installs the onfailure unit and chmods the onfailure script', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'install-pull-deploy.sh'), 'utf8');
  assert.match(src, /gatetest-pull-deploy-onfailure\.service/);
  assert.match(src, /pull-deploy-onfailure\.sh/);
});

// ── issue #706 part 2: the "Production deploy stalled" issue ───────────────

test('deploy-box.yml poll-pull-deploy job reports to the "Production deploy stalled" issue', () => {
  let yaml;
  try { yaml = require(path.join(ROOT, 'node_modules', 'js-yaml')); } catch { yaml = require('js-yaml'); }
  const wf = yaml.load(fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy-box.yml'), 'utf8'));
  const job = wf.jobs['poll-pull-deploy'];
  assert.equal(job.permissions.issues, 'write', 'needs issues: write to manage the stalled-deploy issue');
  const checkout = job.steps.find((s) => /actions\/checkout@/.test(s.uses || ''));
  assert.equal(checkout.with['fetch-depth'], 0, 'full history so unshipped merges can be listed');
  const report = job.steps.find((s) => /deploy-stalled-issue\.js/.test(s.run || ''));
  assert.ok(report, 'a step runs deploy-stalled-issue.js');
  assert.equal(String(report.if), 'always()', 'reported whether the poll succeeded or failed');
  assert.match(report.run, /--state "\$STATE"/);
  assert.match(report.run, /STATE="stalled"/);
  assert.match(report.run, /STATE="resolved"/);
  assert.match(report.run, /not checked: poll outcome ambiguous/, 'the ambiguous "not checked" case is never reported as resolved');
  assert.match(report.run, /--source "deploy-box\.yml poll-pull-deploy"/);
  assert.ok(!/\|\|\s*true\b/.test(report.run), 'no swallowed-error pattern (bash-safety pipe-true)');
});

// ── 2026-10-25: the checkout is current, the build that serves is not ──────
// PR 6987 merged (main 0a6a5327). Tick 1: deploy-on-box.sh reset the box's
// checkout to 0a6a5327 in its sync phase, then its build failed —
// "deploy-on-box.sh exited 1", consecutiveFailures 1. Tick 2: HEAD ==
// origin/main and the OLD build's BUILD_ID was still on disk, so this script
// reported "up-to-date", consecutiveFailures 0, while /api/platform-status
// went on reporting 4f023df4. The failure streak was erased and nothing
// outside the box said why the build failed.
//
// The origin's deploy-on-box.sh here is a stub that behaves like the real one
// where it matters: step markers, the sync before the build, and a marked
// build only when the build succeeds. It fails at its build step while
// STUB_FAIL_FLAG exists, after printing output that includes a credential
// shape and more lines than the tail keeps.
const INCIDENT_STUB = `#!/usr/bin/env bash
set -euo pipefail
step() { echo "[deploy] step: $1"; }
step sync
git fetch -q origin main
git reset -q --hard "\${PULL_DEPLOY_TARGET_COMMIT:-origin/main}"
AFTER="$(git rev-parse HEAD)"
echo "ARGS=$*" >> "\${STUB_RECORD_FILE:?}"
step toolchain
echo "[deploy] toolchain: node \${STUB_NODE:-v22.22.0}, npm \${STUB_NPM:-10.9.4}"
if [ -n "\${STUB_TOOLCHAIN_FAIL:-}" ]; then
  echo "[deploy] ERROR: toolchain: this box builds with Node \${STUB_NODE:-v22.22.0} but website/package.json requires Node >=20.9.0" >&2
  exit 17
fi
if [ -n "\${STUB_NO_ENGINES:-}" ]; then
  echo "[deploy] toolchain: no engines.node in this commit — floor not checked"
else
  echo "[deploy] toolchain: Node \${STUB_NODE:-v22.22.0} meets the build's floor >=20.9.0"
fi
step npm-install-root
echo "install-line: added 812 packages"
step build
for i in $(seq 1 30); do echo "build-noise-line-$i"; done
echo "GLUECRON_TOKEN=gcdt_box_secret_must_not_leak_1234"
echo "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123"
if [ -e "\${STUB_FAIL_FLAG:?}" ]; then
  echo "npm ERR! code ELIFECYCLE"
  exit 1
fi
mkdir -p website/.next
echo built > website/.next/BUILD_ID
printf '%s\\n' "$AFTER" > website/.next/GATETEST_BUILT_COMMIT
printf 'node=%s\\nnpm=%s\\n' "\${STUB_NODE:-v22.22.0}" "\${STUB_NPM:-10.9.4}" > website/.next/GATETEST_BUILT_TOOLCHAIN
step restart
step health
echo "[deploy] health: reports $AFTER"
`;

/** Origin moves to v2, whose deploy-on-box.sh is INCIDENT_STUB. */
function advanceOriginWithIncidentStub(tmp, origin) {
  const up = path.join(tmp, 'up-incident');
  git(tmp, 'clone', '-q', origin, up);
  git(up, 'config', 'user.email', 't@example.invalid');
  git(up, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(up, 'app.txt'), 'v2\n');
  fs.writeFileSync(path.join(up, 'scripts', 'deploy', 'deploy-on-box.sh'), INCIDENT_STUB);
  // The box runs ITS OWN checkout's copy of the tail parser, as on the real box.
  fs.copyFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-log-tail.js'), path.join(up, 'scripts', 'deploy', 'deploy-log-tail.js'));
  git(up, 'add', '-A');
  git(up, 'commit', '-q', '-m', 'v2');
  git(up, 'push', '-q', 'origin', 'main');
  return git(up, 'rev-parse', 'HEAD');
}

/**
 * The box at v1, built and verified serving (marker in its own
 * website/.next, the default path), origin at v2. The parser's own
 * dependencies are reached from the checkout's scripts/deploy — link the
 * real repo's in so the box's copy of deploy-log-tail.js resolves them.
 */
function makeIncidentBox() {
  const b = makeBoxAtV1();
  const v1 = git(b.box, 'rev-parse', 'HEAD');
  fs.mkdirSync(path.join(b.box, 'website', '.next'), { recursive: true });
  fs.writeFileSync(path.join(b.box, 'website', '.next', 'BUILD_ID'), 'v1-build\n');
  fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${v1}\n`);
  fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_TOOLCHAIN'), 'node=v20.18.0\nnpm=10.8.2\n');
  seedStatus(b.tmp, { before: v1, after: v1, result: 'deployed', serving: v1 });
  const v2 = advanceOriginWithIncidentStub(b.tmp, b.origin);
  return { ...b, v1, v2, failFlag: path.join(b.tmp, 'fail-build'), recordFile: path.join(b.tmp, 'stub-record.txt') };
}

/** Links the parser's dependencies (outside scripts/deploy) into the box checkout. */
function linkParserDeps(box) {
  for (const rel of ['src', path.join('scripts', 'lib'), 'website/app/lib']) {
    const dest = path.join(box, rel);
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(path.join(ROOT, rel), dest);
  }
}

// The backoff's clock (PULL_DEPLOY_CLOCK_EPOCH). Every tick of a test names
// its moment, so "the next timer tick" is T0 + 300, not however fast the test
// machine is.
const T0 = 1_800_000_000;

function tick(b, clock = T0, extra = {}) {
  linkParserDeps(b.box);
  return run(b.box, b.tmp, {
    PULL_DEPLOY_EXPECTED_ORIGIN: b.originUrl, STUB_RECORD_FILE: b.recordFile, STUB_FAIL_FLAG: b.failFlag,
    PULL_DEPLOY_CLOCK_EPOCH: String(clock), ...extra,
  });
}
const deployCalls = (b) => (fs.existsSync(b.recordFile) ? fs.readFileSync(b.recordFile, 'utf8').trim().split('\n') : []);

test('2026-10-25 sequence: failed build -> failed/1; checkout current but build stale -> rebuild, failed/2; then deployed/0; then up-to-date/0', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'the box-specific build failure\n');

    // Tick 1: the build of v2 fails after the sync moved the checkout to v2.
    const t1 = tick(b, T0);
    assert.equal(t1.r.status, 1, t1.r.stdout + t1.r.stderr);
    const s1 = readStatus(t1.statusFile);
    assert.equal(s1.result, 'failed');
    assert.equal(s1.consecutiveFailures, 1);
    assert.equal(s1.reason, 'deploy-on-box.sh exited 1 at step build');
    assert.equal(s1.step, 'build');
    assert.equal(s1.before, b.v1);
    assert.equal(s1.after, b.v2);
    assert.equal(s1.built, b.v1, 'the build on disk is still v1');
    assert.equal(s1.serving, b.v1, 'production is still on v1');
    assert.equal(git(b.box, 'rev-parse', 'HEAD'), b.v2, 'the precondition of the incident: the checkout already moved');

    // The tail: that step's output only, its last lines, redacted, capped.
    const { TAIL_MAX_LINES, TAIL_MAX_CHARS } = require('../scripts/deploy/deploy-log-tail');
    const tail = s1.logTail.split('\n');
    assert.equal(tail.length, TAIL_MAX_LINES, 'the step printed more lines than the cap; exactly the cap is kept');
    assert.equal(tail[tail.length - 1], 'npm ERR! code ELIFECYCLE');
    assert.doesNotMatch(s1.logTail, /install-line/, 'lines from an earlier step are not this step\'s output');
    assert.doesNotMatch(s1.logTail, /build-noise-line-1$/m, 'only the end of the step is kept');
    assert.doesNotMatch(s1.logTail, /gcdt_box_secret_must_not_leak/); // gluecron:allow-secret
    assert.doesNotMatch(s1.logTail, /abcdefghijklmnopqrstuvwxyz0123/);
    assert.match(s1.logTail, /GLUECRON_TOKEN=\[redacted:/);
    assert.ok(s1.logTail.length <= TAIL_MAX_CHARS);
    // Nothing unredacted anywhere in the status file.
    assert.doesNotMatch(fs.readFileSync(t1.statusFile, 'utf8'), /gcdt_box_secret_must_not_leak/); // gluecron:allow-secret

    // Tick 2, the next timer tick — the tick that said "up-to-date".
    // Checkout == origin/main, the old build's BUILD_ID is on disk; the build
    // on disk is not v2. One failure so far, so the backoff allows the retry.
    const t2 = tick(b, T0 + 300);
    assert.equal(t2.r.status, 1, t2.r.stdout + t2.r.stderr);
    assert.match(t2.r.stdout, new RegExp(`build on disk is from ${b.v1.slice(0, 12)} .* rebuilding`));
    const args = fs.readFileSync(b.recordFile, 'utf8').trim().split('\n');
    assert.deepEqual(args, ['ARGS=', 'ARGS=--force-build'], 'tick 2 must attempt the rebuild');
    const s2 = readStatus(t2.statusFile);
    assert.equal(s2.result, 'failed', 'never "up-to-date" while the serving build is not origin/main');
    assert.equal(s2.consecutiveFailures, 2, 'the streak continues — the stalled-deploy readers see 2');
    assert.equal(s2.firstFailedAt, s1.firstFailedAt);
    assert.equal(s2.step, 'build');
    assert.equal(s2.serving, b.v1);
    assert.equal(s2.attempts, 2);
    assert.match(s2.nextRetryAt, /^\d{4}-\d\d-\d\dT/);

    // What the readers make of tick 2: the public shape names the step but
    // never carries the tail; the admin shape carries it.
    const { readLastPullDeploy } = require('../website/app/lib/pull-deploy-status');
    const pub = readLastPullDeploy({ filePath: t2.statusFile });
    assert.equal(pub.result, 'failed');
    assert.equal(pub.consecutiveFailures, 2);
    assert.equal(pub.failedStep, 'build');
    assert.equal(pub.servingCommit, b.v1);
    assert.equal(pub.to, b.v2);
    assert.equal('logTail' in pub, false);
    const admin = readLastPullDeploy({ filePath: t2.statusFile, includeLogTail: true });
    assert.match(admin.logTail, /npm ERR! code ELIFECYCLE/);

    // Tick 3: whatever broke the build on the box is fixed — the rebuild
    // succeeds, the streak resets, and the build on disk is v2.
    // After two failures the retry waits two ticks (T0+300 + 600, less slack).
    fs.rmSync(b.failFlag);
    const t3 = tick(b, T0 + 900);
    assert.equal(t3.r.status, 0, t3.r.stdout + t3.r.stderr);
    const s3 = readStatus(t3.statusFile);
    assert.equal(s3.result, 'deployed');
    assert.equal(s3.consecutiveFailures, 0);
    assert.equal(s3.firstFailedAt, '');
    assert.equal(s3.built, b.v2);
    assert.equal(s3.serving, b.v2);
    assert.equal(s3.step, '');
    assert.equal(s3.logTail, '');
    assert.match(s3.reason, /^rebuilt: the checkout is at .* but the build on disk is from /);
    assert.equal(s3.attempts, 0);
    assert.equal(s3.nextRetryAt, '');
    assert.equal(fs.existsSync(path.join(b.tmp, 'status.json.attempt')), false, 'a success clears the attempt record');

    // Tick 4: now — and only now — up to date, with nothing run.
    const t4 = tick(b, T0 + 1200);
    assert.equal(t4.r.status, 0, t4.r.stdout + t4.r.stderr);
    const s4 = readStatus(t4.statusFile);
    assert.equal(s4.result, 'up-to-date');
    assert.equal(s4.consecutiveFailures, 0);
    assert.equal(s4.built, b.v2);
    assert.equal(s4.serving, b.v2);
    assert.equal(fs.readFileSync(b.recordFile, 'utf8').trim().split('\n').length, 3, 'tick 4 runs no deploy');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('the build on disk is the target but no deploy verified it serving (restart or health failed): re-verifies WITHOUT --force-build, never "up-to-date" on its own say-so', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    // v2 was built and swapped, then the restart/health step failed: the
    // marker says v2, the last verified serving commit is still v1.
    git(b.box, 'fetch', '-q', 'origin');
    git(b.box, 'reset', '-q', '--hard', 'origin/main');
    fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${b.v2}\n`);
    seedStatus(b.tmp, { before: b.v1, after: b.v2, result: 'failed', reason: 'deploy-on-box.sh exited 16 at step health', consecutiveFailures: 1, firstFailedAt: '2026-10-25T06:38:32Z', serving: b.v1 });
    const t = tick(b);
    assert.equal(t.r.status, 0, t.r.stdout + t.r.stderr);
    assert.match(t.r.stdout, /no deploy has verified it serving \(last verified serving: .* — verifying/);
    // deploy-on-box.sh's own up-to-date branch does the check (marker + one
    // request); --force-build would mean a rebuild and a restart.
    assert.deepEqual(deployCalls(b), ['ARGS='], 'a verify-only tick never passes --force-build');
    const s = readStatus(t.statusFile);
    assert.equal(s.result, 'deployed');
    assert.equal(s.serving, b.v2);
    assert.match(s.reason, /^verified: the build on disk is /);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('status lines from before "serving" existed: a "deployed" line counts as verified serving; any other line is unknown and rebuilds', { skip: SKIP_REAL_RUN }, () => {
  for (const [label, legacy, expect] of [
    ['legacy deployed', 'deployed', 'up-to-date'],
    ['legacy up-to-date', 'up-to-date', 'deployed'],
  ]) {
    const b = makeIncidentBox();
    try {
      git(b.box, 'fetch', '-q', 'origin');
      git(b.box, 'reset', '-q', '--hard', 'origin/main');
      fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${b.v2}\n`);
      // The pre-2026-10-25 line shape: no built / serving / step / logTail.
      fs.writeFileSync(path.join(b.tmp, 'status.json'), `${JSON.stringify({ at: '2026-10-25T06:00:00Z', before: b.v1, after: b.v2, result: legacy, reason: '', consecutiveFailures: 0, firstFailedAt: '', run: '' })}\n`);
      const t = tick(b);
      assert.equal(t.r.status, 0, `${label}: ${t.r.stdout}${t.r.stderr}`);
      assert.equal(readStatus(t.statusFile).result, expect, label);
      // The marker matches, so an unknown "serving" is re-verified, not rebuilt.
      assert.deepEqual(deployCalls(b), expect === 'deployed' ? ['ARGS='] : [], label);
    } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
  }
});

test('a deploy script with no step markers still fails truthfully: "(no step recorded)", empty step', { skip: SKIP_REAL_RUN }, () => {
  const { tmp, box, origin, originUrl } = makeBoxAtV1();
  try {
    advanceOriginLinear(tmp, origin);
    linkParserDeps(box);
    fs.copyFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-log-tail.js'), path.join(box, 'scripts', 'deploy', 'deploy-log-tail.js'));
    const { r, statusFile } = run(box, tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: originUrl, STUB_RECORD_FILE: path.join(tmp, 'rec'), STUB_EXIT: '7' });
    assert.equal(r.status, 7);
    const s = readStatus(statusFile);
    assert.equal(s.reason, 'deploy-on-box.sh exited 7 (no step recorded)');
    assert.equal(s.step, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('when the tail parser cannot run, the failure is still recorded — with no tail, never an unredacted one', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'x');
    // No linkParserDeps: the box's copy of deploy-log-tail.js cannot load
    // its redaction modules, so node exits non-zero.
    const t = run(b.box, b.tmp, { PULL_DEPLOY_EXPECTED_ORIGIN: b.originUrl, STUB_RECORD_FILE: b.recordFile, STUB_FAIL_FLAG: b.failFlag });
    assert.equal(t.r.status, 1, t.r.stdout + t.r.stderr);
    const s = readStatus(t.statusFile);
    assert.equal(s.result, 'failed');
    assert.equal(s.reason, 'deploy-on-box.sh exited 1 (no step recorded)');
    assert.match(s.logTail, /^\(no log tail: /);
    assert.doesNotMatch(fs.readFileSync(t.statusFile, 'utf8'), /gcdt_box_secret_must_not_leak/); // gluecron:allow-secret
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

// ── the step names: one list, two scripts ──────────────────────────────────

test('every step deploy-on-box.sh announces is in deploy-log-tail.js STEPS, in the same order, and nothing else is', () => {
  const { STEPS } = require('../scripts/deploy/deploy-log-tail');
  const onBox = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-on-box.sh'), 'utf8');
  const called = [...onBox.matchAll(/^\s*step ([a-z-]+)\s*$/gm)].map((m) => m[1]);
  assert.deepEqual(called, [...STEPS]);
  assert.match(onBox, /^step\(\) \{ echo "\[deploy\] step: \$1"; \}$/m, 'the marker format the parser reads');
});

test('deploy-log-tail: last valid marker wins; an unknown step word is not a step; ANSI and control characters go', () => {
  const { failingStep } = require('../scripts/deploy/deploy-log-tail');
  const out = failingStep('[deploy] step: sync\nok\n[deploy] step: build\n\x1b[31mred\x1b[0m\rline\n[deploy] step: bogus\nafter bogus\n');
  assert.equal(out.step, 'build');
  assert.equal(out.tail, 'redline\n[deploy] step: bogus\nafter bogus');
  assert.deepEqual(failingStep('no markers\nat all'), { step: '', tail: 'no markers\nat all' });
  assert.deepEqual(failingStep(''), { step: '', tail: '' });
});

test('deploy-log-tail: redacts before it cuts, so a credential split by the line cap is still caught', () => {
  const { failingStep, TAIL_MAX_LINE_CHARS } = require('../scripts/deploy/deploy-log-tail');
  const token = 'ghp_' + 'A'.repeat(40); // gluecron:allow-secret
  const line = `${'x'.repeat(TAIL_MAX_LINE_CHARS - 10)} ${token}`;
  const out = failingStep(`[deploy] step: build\n${line}\n`);
  assert.doesNotMatch(out.tail, /ghp_A/);
  assert.ok(out.tail.split('\n').every((l) => l.length <= TAIL_MAX_LINE_CHARS + 2));
});

test('deploy-log-tail CLI: line 1 the step, line 2 one JSON string literal', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'deploy', 'deploy-log-tail.js')], {
    input: '[deploy] step: prebuild\nError: "quoted"\\back\n', encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const [step, literal, rest] = r.stdout.split('\n');
  assert.equal(step, 'prebuild');
  assert.equal(JSON.parse(literal), 'Error: "quoted"\\back');
  assert.equal(rest, '');
});

// ── deploy-on-box.sh: its own "nothing to do" and its health step ───────────
// Run for real, cut at the line that starts the work, with curl faked on PATH:
// a body for /api/platform-status, 200 for the smoke probes.
const ON_BOX_TEXT = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-on-box.sh'), 'utf8').replace(/\r\n/g, '\n');
const FAKE_HEALTH_CURL = `#!/usr/bin/env bash
if [ -n "\${FAKE_CURL_ARGV_LOG:-}" ]; then printf '%s\\n' "$*" >> "$FAKE_CURL_ARGV_LOG"; fi
for a in "$@"; do
  if [ "$a" = "%{http_code}" ]; then printf '200'; exit 0; fi
done
printf '%s' "\${FAKE_PLATFORM_STATUS:-}"
`;

function onBoxEnv(tmp, extra) {
  const bin = path.join(tmp, 'fakecurl');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'curl'), FAKE_HEALTH_CURL, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...extra };
}

test('deploy-on-box.sh at the target commit: "nothing to do" only when the build on disk AND the live site are that commit', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const { tmp, box } = makeBoxAtV1();
  try {
    const head = git(box, 'rev-parse', 'HEAD');
    const cut = ON_BOX_TEXT.indexOf('echo "[deploy] $BEFORE -> $AFTER"');
    assert.ok(cut > 0);
    const decide = (marker, live) => {
      fs.rmSync(path.join(box, 'website'), { recursive: true, force: true });
      fs.mkdirSync(path.join(box, 'website', '.next'), { recursive: true });
      fs.writeFileSync(path.join(box, 'website', '.next', 'BUILD_ID'), 'b\n');
      if (marker) fs.writeFileSync(path.join(box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${marker}\n`);
      return spawnSync('bash', ['-s'], {
        input: ON_BOX_TEXT.slice(0, cut), cwd: box, encoding: 'utf8',
        env: onBoxEnv(tmp, { GATETEST_APP_DIR: box, FAKE_PLATFORM_STATUS: JSON.stringify({ product: 'gatetest', commit: live, lastTallrigDeploy: { commit: head } }) }),
      });
    };
    const current = decide(head, head);
    assert.equal(current.status, 0, current.stderr);
    assert.match(current.stdout, /built and serving — nothing to do/);
    const staleBuild = decide('4'.repeat(40), head);
    assert.match(staleBuild.stdout, /the build on disk is from 4{40} — rebuilding/);
    const unmarked = decide(null, head);
    assert.match(unmarked.stdout, /an unmarked older build — rebuilding/);
    // The first "commit" key is the build stamp; a nested one never counts.
    const oldProcess = decide(head, '4'.repeat(40));
    assert.match(oldProcess.stdout, /does not report it — rebuilding and restarting/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('deploy-on-box.sh health step: exit 0 only when the public site reports the deployed commit; otherwise 16, naming what it reports', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-health-'));
  try {
    const fnOf = (name) => {
      const m = ON_BOX_TEXT.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
      assert.ok(m, `deploy-on-box.sh defines ${name}()`);
      return m[0];
    };
    const start = ON_BOX_TEXT.indexOf('step health');
    assert.ok(start > 0);
    const sha = 'e'.repeat(40);
    const lineOf = (prefix) => {
      const line = ON_BOX_TEXT.split('\n').find((l) => l.startsWith(prefix));
      assert.ok(line, `deploy-on-box.sh sets ${prefix}`);
      return line;
    };
    const script = [
      'set -euo pipefail', 'sleep() { :; }', fnOf('step'),
      lineOf('PUBLIC_HOST='), lineOf('HEALTH_URL='), fnOf('served_commit'), fnOf('runtime_commit_override'),
      `AFTER=${sha}`, ON_BOX_TEXT.slice(start),
    ].join('\n');
    const unitEnv = path.join(tmp, 'platform.env');
    const runHealth = (live, extra = {}) => spawnSync('bash', ['-s'], {
      input: script, encoding: 'utf8', cwd: tmp,
      env: onBoxEnv(tmp, {
        GATETEST_HEALTH_TIMEOUT_S: '0', GATETEST_UNIT_ENV_FILE: unitEnv,
        FAKE_PLATFORM_STATUS: live === null ? '' : JSON.stringify({ product: 'gatetest', commit: live }), ...extra,
      }),
    });
    const ok = runHealth(sha);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /health: .* reports e{40}/);
    const old = runHealth('4'.repeat(40));
    assert.equal(old.status, 16, old.stdout + old.stderr);
    assert.match(old.stderr, /reports commit '4{40}', not e{40}.*old process is serving/);
    const unreadable = runHealth(null);
    assert.equal(unreadable.status, 16);
    assert.match(unreadable.stderr, /reports commit 'none'/);
    // A runtime GIT_COMMIT (the web unit's env files) overrides the stamped
    // commit (app/lib/engine-build.js): exit 16 names the file, never the value.
    fs.writeFileSync(unitEnv, 'OTHER=x\nGIT_COMMIT=4444444stale\n');
    const pinned = runHealth('4444444stale');
    assert.equal(pinned.status, 16);
    assert.match(pinned.stderr, new RegExp(`GIT_COMMIT is set in the web unit's environment \\(${unitEnv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)`));
    fs.writeFileSync(unitEnv, 'GIT_COMMIT=\n');
    assert.doesNotMatch(runHealth('4'.repeat(40)).stderr, /GIT_COMMIT is set/, 'a blank GIT_COMMIT is unset to engine-build.js');
    // The probed host follows PULL_DEPLOY_PUBLIC_HOST, as blue/green's does.
    const argvLog = path.join(tmp, 'curl-argv');
    const other = runHealth(sha, { PULL_DEPLOY_PUBLIC_HOST: 'staging.example.invalid', FAKE_CURL_ARGV_LOG: argvLog });
    assert.equal(other.status, 0, other.stdout + other.stderr);
    const probed = fs.readFileSync(argvLog, 'utf8');
    assert.match(probed, /https:\/\/staging\.example\.invalid\/api\/platform-status/);
    assert.doesNotMatch(probed, /gatetest\.io/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ── backoff: a failure that repeats is not rebuilt every tick (review of PR 6994) ──
// Without it, "rebuild until built and serving" turns a deterministic build
// failure into npm install + next build on the production box every five
// minutes, and a failing health check into a restart every five minutes.

const attemptRecord = (b) => {
  const f = path.join(b.tmp, 'status.json.attempt');
  if (!fs.existsSync(f)) return null;
  return Object.fromEntries(fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => l.split('=')));
};

test('BACKOFF: three failing ticks on the same commit run deploy-on-box.sh fewer than three times; held ticks are "backoff", never healthy', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'deterministic failure\n');
    const t1 = tick(b, T0);
    assert.equal(t1.r.status, 1);
    const t2 = tick(b, T0 + 10);
    const t3 = tick(b, T0 + 20);
    assert.ok(deployCalls(b).length < 3, `deploy-on-box.sh ran ${deployCalls(b).length} times in three ticks`);
    assert.equal(deployCalls(b).length, 1);
    for (const t of [t2, t3]) {
      assert.equal(t.r.status, 75, t.r.stdout + t.r.stderr);
      const s = readStatus(t.statusFile);
      assert.equal(s.result, 'backoff');
      assert.equal(s.consecutiveFailures, 1, 'carried, never reset');
      assert.notEqual(s.firstFailedAt, '');
      assert.equal(s.step, 'build', 'the failing step stays visible while held');
      assert.match(s.logTail, /npm ERR! code ELIFECYCLE/);
      assert.equal(s.attempts, 1);
      assert.match(s.nextRetryAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.match(s.reason, /^holding: 1 failed deploy attempt\(s\) at [0-9a-f]{12}, last at step build; next retry at /);
    }
    // Every reader renders it as a failure.
    const { readLastPullDeploy } = require('../website/app/lib/pull-deploy-status');
    const pub = readLastPullDeploy({ filePath: t3.statusFile });
    assert.equal(pub.result, 'backoff');
    assert.equal(pub.failedStep, 'build');
    assert.equal(pub.failedAttempts, 1);
    assert.match(pub.nextRetryAt, /^\d{4}-/);
    assert.equal('logTail' in pub, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('BACKOFF schedule: retries after 1, 2, 4, 8 timer ticks, then at most hourly', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'deterministic failure\n');
    let now = T0;
    const waits = [];
    for (let attempt = 1; attempt <= 6; attempt++) {
      const before = deployCalls(b).length;
      // One second before the record's next retry: held.
      if (attempt > 1) {
        const held = tick(b, Number(attemptRecord(b).next) - 1);
        assert.equal(held.r.status, 75, `attempt ${attempt} early`);
        assert.equal(deployCalls(b).length, before);
        now = Number(attemptRecord(b).next);
      }
      const t = tick(b, now);
      assert.equal(t.r.status, 1, `attempt ${attempt}: ${t.r.stdout}${t.r.stderr}`);
      assert.equal(deployCalls(b).length, before + 1);
      const rec = attemptRecord(b);
      assert.equal(Number(rec.attempts), attempt);
      waits.push(Number(rec.next) - now);
    }
    // 300 s × 2^(n-1), less a tenth as slack for the timer, capped at 3600.
    assert.deepEqual(waits, [270, 540, 1080, 2160, 3240, 3240]);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('BACKOFF ends the moment origin/main moves: the new commit is tried at once', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'deterministic failure\n');
    tick(b, T0);
    assert.equal(tick(b, T0 + 10).r.status, 75, 'held while main has not moved');
    // A fix lands on main.
    const up = path.join(b.tmp, 'up-incident');
    git(up, 'pull', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(up, 'app.txt'), 'v3\n');
    git(up, 'add', '-A');
    git(up, 'commit', '-q', '-m', 'v3');
    git(up, 'push', '-q', 'origin', 'main');
    const v3 = git(up, 'rev-parse', 'HEAD');
    fs.rmSync(b.failFlag);
    const t = tick(b, T0 + 20);
    assert.equal(t.r.status, 0, t.r.stdout + t.r.stderr);
    assert.equal(deployCalls(b).length, 2);
    const s = readStatus(t.statusFile);
    assert.equal(s.result, 'deployed');
    assert.equal(s.after, v3);
    assert.equal(s.attempts, 0);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('BACKOFF counts a run killed mid-deploy (the attempt is recorded before it runs); PULL_DEPLOY_RETRY_NOW=1 overrides', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    git(b.box, 'fetch', '-q', 'origin');
    git(b.box, 'reset', '-q', '--hard', 'origin/main');
    // A run that was killed: its attempt record is there, and the last status
    // line is the OnFailure append (no after, no serving).
    fs.writeFileSync(path.join(b.tmp, 'status.json.attempt'), `target=${b.v2}\nattempts=1\nnext=${T0 + 270}\nnextAt=2027-01-15T08:04:30Z\n`);
    fs.writeFileSync(path.join(b.tmp, 'status.json'), `${JSON.stringify({ at: '2027-01-15T08:00:00Z', before: '', after: '', result: 'failed', reason: 'gatetest-pull-deploy.service was killed before it could record its own status', consecutiveFailures: null, firstFailedAt: '2027-01-15T08:00:00Z', run: 'killed' })}\n`);
    const held = tick(b, T0 + 100);
    assert.equal(held.r.status, 75, held.r.stdout + held.r.stderr);
    assert.equal(deployCalls(b).length, 0);
    const s = readStatus(held.statusFile);
    assert.equal(s.result, 'backoff');
    assert.equal(s.consecutiveFailures, 1, 'the killed run is the streak');
    assert.equal(s.nextRetryAt, '2027-01-15T08:04:30Z');
    const forced = tick(b, T0 + 100, { PULL_DEPLOY_RETRY_NOW: '1' });
    assert.equal(forced.r.status, 0, forced.r.stdout + forced.r.stderr);
    assert.deepEqual(deployCalls(b), ['ARGS=--force-build'], 'no marker on disk for v2, so this is a rebuild');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('deploy-log-tail --carry: repeats the last line\'s step and tail; anything unreadable is empty', () => {
  const { carried } = require('../scripts/deploy/deploy-log-tail');
  assert.deepEqual(carried('{"step":"swap","logTail":"x"}\n{"step":"build","logTail":"npm ERR!"}\n'), { step: 'build', tail: 'npm ERR!' });
  assert.deepEqual(carried('{"step":"<bogus>","logTail":7}'), { step: '', tail: '' });
  assert.deepEqual(carried('not json'), { step: '', tail: '' });
  assert.deepEqual(carried(''), { step: '', tail: '' });
});

test('deploy-log-tail: the two redactors leave no debris ("STRIPE_SECRET_KEY=[redacted:env-value] Stripe Live Key]")', () => {
  const { failingStep } = require('../scripts/deploy/deploy-log-tail');
  const key = 'sk_live_' + 'a'.repeat(30); // gluecron:allow-secret
  const { tail } = failingStep(`[deploy] step: build\nSTRIPE_SECRET_KEY=${key}\nOPENAI_API_KEY="${'b'.repeat(40)}"`);
  assert.doesNotMatch(tail, /sk_live_a|bbbbbbbb/);
  assert.doesNotMatch(tail, /\] [A-Z][a-z]+ [A-Za-z ]+\]/, `no half-overwritten marker: ${tail}`);
  assert.match(tail, /^STRIPE_SECRET_KEY=\[redacted:[a-z-]+\]$/m);
});

// ── the toolchain: what the box builds with, and the build's Node floor ─────
// 2026-10-25: PR 6987 put a Node-22.15+ generator in the website prebuild and
// every production deploy failed for an hour. The box builds with its own
// system Node, which nobody had measured, and the repository declared only
// engines ">=20". deploy-on-box.sh now prints the Node and npm it builds
// with, refuses (exit 17, step "toolchain") below website/package.json
// engines.node before installing anything, and marks the build with them;
// pull-deploy.sh carries both into the status file.

/** deploy-on-box.sh's toolchain step, run for real, with `node --version` faked on PATH. */
function runToolchainStep(tmp, { nodeVersion, npmVersion = '10.9.4', engines, noNode = false, pkg }) {
  const fnOf = (name) => {
    const m = ON_BOX_TEXT.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
    assert.ok(m, `deploy-on-box.sh defines ${name}()`);
    return m[0];
  };
  // The whole step: from its marker to the next one.
  const start = ON_BOX_TEXT.indexOf('step toolchain');
  const end = ON_BOX_TEXT.indexOf('step build-lock', start);
  assert.ok(start > 0 && end > start, 'the toolchain step is in deploy-on-box.sh');
  const work = fs.mkdtempSync(path.join(tmp, 'tc-'));
  fs.mkdirSync(path.join(work, 'website'));
  // pkg: the raw website/package.json text (null: no file at all).
  const pkgText = pkg !== undefined ? pkg : JSON.stringify(engines === undefined ? { name: 'website' } : { name: 'website', engines: { node: engines } });
  if (pkgText !== null) fs.writeFileSync(path.join(work, 'website', 'package.json'), pkgText);
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  // `node --version` is the box's; every other node call (the floor reader) is
  // real. noNode: a node that cannot run at all (127 for everything) — the
  // runner's own node may sit anywhere on PATH, so it is shadowed, not removed.
  const fakeNode = noNode
    ? '#!/usr/bin/env bash\nexit 127\n'
    : `#!/usr/bin/env bash\nif [ "\${1:-}" = "--version" ]; then echo "${nodeVersion}"; exit 0; fi\nexec "${process.execPath}" "$@"\n`;
  fs.writeFileSync(path.join(bin, 'node'), fakeNode, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'npm'), `#!/usr/bin/env bash\necho "${npmVersion}"\n`, { mode: 0o755 });
  const script = [
    'set -euo pipefail', fnOf('step'), fnOf('is_version'), fnOf('version_at_least'), fnOf('node_floor'),
    ON_BOX_TEXT.slice(start, end),
  ].join('\n');
  return spawnSync('bash', ['-s'], { input: script, cwd: work, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
}

test('toolchain step: prints the box\'s Node and npm, and refuses (exit 17) below website/package.json engines.node — compared as numbers', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-toolchain-'));
  try {
    const ok = runToolchainStep(tmp, { nodeVersion: 'v22.22.2', npmVersion: '10.9.7', engines: '>=20.9.0' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /^\[deploy\] step: toolchain$/m);
    assert.match(ok.stdout, /^\[deploy\] toolchain: node v22\.22\.2, npm 10\.9\.7$/m, 'the line pull-deploy.sh reads');
    assert.match(ok.stdout, /Node v22\.22\.2 meets the build's floor >=20\.9\.0/);

    // The floor itself passes; one patch below it does not (the measured red: Next 16 refuses 20.8.1).
    assert.equal(runToolchainStep(tmp, { nodeVersion: 'v20.9.0', engines: '>=20.9.0' }).status, 0);
    const old = runToolchainStep(tmp, { nodeVersion: 'v20.8.1', npmVersion: '10.1.0', engines: '>=20.9.0' });
    assert.equal(old.status, 17, old.stdout + old.stderr);
    assert.match(old.stdout, /^\[deploy\] toolchain: node v20\.8\.1, npm 10\.1\.0$/m, 'a refused attempt still names its Node');
    assert.match(old.stderr, /toolchain: this box builds with Node v20\.8\.1 but website\/package\.json requires Node >=20\.9\.0/);
    assert.doesNotMatch(old.stdout, /meets the build's floor/);

    // Numbers, not strings: 20.10.0 > 20.9.0, and 20.9.0 < 20.10.0.
    assert.equal(runToolchainStep(tmp, { nodeVersion: 'v20.10.0', engines: '>=20.9.0' }).status, 0);
    assert.equal(runToolchainStep(tmp, { nodeVersion: 'v20.9.0', engines: '>=20.10.0' }).status, 17);
    assert.equal(runToolchainStep(tmp, { nodeVersion: 'v9.99.99', engines: '>=20.9.0' }).status, 17);

    // A malformed floor or an unknown Node is a refusal, never a pass. (A
    // MISSING engines.node is not malformed — see the next test.)
    for (const engines of ['^20', '>=20', '20.9.0', '>=20.9.0 <23', '', null, 20]) {
      const r = runToolchainStep(tmp, { nodeVersion: 'v22.22.2', engines });
      assert.equal(r.status, 17, `engines ${JSON.stringify(engines)}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /declares no engines\.node of the form ">=X\.Y\.Z"/);
    }
    const garbled = runToolchainStep(tmp, { nodeVersion: 'not-a-version', engines: '>=20.9.0' });
    assert.equal(garbled.status, 17);
    assert.match(garbled.stderr, /cannot read this box's Node version/);
    const none = runToolchainStep(tmp, { noNode: true, engines: '>=20.9.0' });
    assert.equal(none.status, 17, none.stdout + none.stderr);
    assert.match(none.stdout, /toolchain: node none, npm 10\.9\.4/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('toolchain step runs before anything is installed or built; exit 17 is documented', () => {
  const at = (needle) => {
    const i = ON_BOX_TEXT.indexOf(needle);
    assert.ok(i > 0, needle);
    return i;
  };
  assert.ok(at('step toolchain') < at('step build-lock'));
  assert.ok(at('step toolchain') < at('npm install --no-audit --no-fund'));
  assert.match(ON_BOX_TEXT, /^# {3}17 {2}toolchain:/m);
  assert.match(ON_BOX_TEXT, /printf 'node=%s\\nnpm=%s\\n' "\$BUILD_NODE" "\$BUILD_NPM" > website\/\.next-staging\/GATETEST_BUILT_TOOLCHAIN/);
});

// The floor is what the build really needs: Next 16's own engines.node (the
// build measured green under the official v20.9.0, v20.10.0, v20.11.0 and
// v20.18.0 tarballs and refused under v20.8.1 — docs/deploy/PULL-DEPLOY.md).
// An upgrade that raises Next's floor must raise ours with it.
const NEXT_PKG = path.join(ROOT, 'website', 'node_modules', 'next', 'package.json');
test('website/package.json engines.node is at least the installed Next\'s own floor', { skip: !fs.existsSync(NEXT_PKG) && 'website dependencies not installed' }, () => {
  const ours = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'package.json'), 'utf8')).engines.node;
  const nexts = JSON.parse(fs.readFileSync(NEXT_PKG, 'utf8')).engines.node;
  const floor = (r) => {
    const m = /^>=\s*(\d+)\.(\d+)\.(\d+)$/.exec(String(r).trim());
    assert.ok(m, `engines.node ${r} is of the form >=X.Y.Z`);
    return m.slice(1).map(Number);
  };
  const [a, b] = [floor(ours), floor(nexts)];
  const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  assert.ok(cmp >= 0, `website engines.node ${ours} is below next's ${nexts}`);
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'package-lock.json'), 'utf8'));
  assert.equal(lock.packages[''].engines.node, ours, 'the lockfile root entry agrees');
});

test('toolchain in the status file: a refused attempt names the box\'s Node; a success marks the build with its own; up-to-date carries both', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    // Tick 1: the box's Node is below the floor — refused at step toolchain.
    const t1 = tick(b, T0, { STUB_TOOLCHAIN_FAIL: '1', STUB_NODE: 'v20.8.1', STUB_NPM: '10.1.0' });
    assert.equal(t1.r.status, 17, t1.r.stdout + t1.r.stderr);
    const s1 = readStatus(t1.statusFile);
    assert.equal(s1.result, 'failed');
    assert.equal(s1.step, 'toolchain');
    assert.equal(s1.reason, 'deploy-on-box.sh exited 17 at step toolchain');
    assert.equal(s1.deployNode, 'v20.8.1');
    assert.equal(s1.deployNpm, '10.1.0');
    assert.equal(s1.buildNode, 'v20.18.0', 'the build on disk (v1) still names what built it');
    assert.equal(s1.buildNpm, '10.8.2');
    const { readLastPullDeploy } = require('../website/app/lib/pull-deploy-status');
    const pub = readLastPullDeploy({ filePath: t1.statusFile });
    assert.equal(pub.deployNode, 'v20.8.1');
    assert.equal(pub.buildNode, 'v20.18.0');

    // Tick 2: Node upgraded, retried now — deployed, the new build marked with it.
    const t2 = tick(b, T0 + 1, { PULL_DEPLOY_RETRY_NOW: '1', STUB_NODE: 'v22.22.2', STUB_NPM: '10.9.7' });
    assert.equal(t2.r.status, 0, t2.r.stdout + t2.r.stderr);
    const s2 = readStatus(t2.statusFile);
    assert.equal(s2.result, 'deployed');
    assert.equal(s2.buildNode, 'v22.22.2');
    assert.equal(s2.buildNpm, '10.9.7');
    assert.equal(s2.deployNode, 'v22.22.2');

    // Tick 3: nothing to do — no deploy ran, both are still named.
    const t3 = tick(b, T0 + 600);
    assert.equal(t3.r.status, 0, t3.r.stdout + t3.r.stderr);
    const s3 = readStatus(t3.statusFile);
    assert.equal(s3.result, 'up-to-date');
    assert.equal(s3.buildNode, 'v22.22.2');
    assert.equal(s3.deployNode, 'v22.22.2', 'carried from the last attempt');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('toolchain in the status file: anything but a bare version is dropped, never spliced into the JSON', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_TOOLCHAIN'), 'node=v20.18.0","x":"y\nnpm=10.8.2 PATH=/opt/secret\n');
    const t = tick(b, T0, { STUB_TOOLCHAIN_FAIL: '1', STUB_NODE: 'v20.8.1", "evil":"1', STUB_NPM: '10.1.0' });
    assert.equal(t.r.status, 17, t.r.stdout + t.r.stderr);
    const s = readStatus(t.statusFile); // parses: nothing was spliced in
    assert.equal(s.buildNode, '');
    assert.equal(s.buildNpm, '');
    assert.equal(s.deployNode, '');
    assert.equal(s.deployNpm, '10.1.0');
    assert.equal('x' in s || 'evil' in s, false);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

// ── E (review of PR 7013): a commit with NO engines.node still deploys ─────
// Every commit before PR 7013 has no engines field in website/package.json.
// Refusing those (exit 17) blocked a rollback to any of them — a revert of
// 7013 on main, or a deploy pinned to an older commit. A MISSING floor now
// warns and continues; a PRESENT but malformed one still exits 17.

const NO_FLOOR_LINE = '[deploy] toolchain: no engines.node in this commit — floor not checked';

test('E: toolchain step with no engines.node warns and continues; a present but malformed one (or an unreadable package.json) still exits 17', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-toolchain-e-'));
  try {
    for (const [label, pkg] of [
      ['no engines field', JSON.stringify({ name: 'website' })],
      ['engines without node', JSON.stringify({ name: 'website', engines: {} })],
      ['engines naming only npm', JSON.stringify({ name: 'website', engines: { npm: '>=10' } })],
    ]) {
      const r = runToolchainStep(tmp, { nodeVersion: 'v22.22.2', pkg });
      assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`);
      assert.ok(r.stdout.split('\n').includes(NO_FLOOR_LINE), `${label}: prints the exact warning line\n${r.stdout}`);
      assert.match(r.stdout, /^\[deploy\] toolchain: node v22\.22\.2, npm 10\.9\.4$/m, `${label}: still names the box's Node`);
      assert.doesNotMatch(r.stdout, /meets the build's floor/, label);
    }
    // Fail-closed for real config errors: present but malformed, or no readable package.json.
    for (const [label, pkg] of [
      ['engines.node null', JSON.stringify({ name: 'website', engines: { node: null } })],
      ['engines.node a caret range', JSON.stringify({ name: 'website', engines: { node: '^20' } })],
      ['engines a string', JSON.stringify({ name: 'website', engines: '>=20.9.0' })],
      ['engines an array', JSON.stringify({ name: 'website', engines: ['>=20.9.0'] })],
      ['package.json not JSON', '{ "name": "website", '],
      ['package.json an array', '[]'],
      ['no package.json', null],
    ]) {
      const r = runToolchainStep(tmp, { nodeVersion: 'v22.22.2', pkg });
      assert.equal(r.status, 17, `${label}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /declares no engines\.node of the form ">=X\.Y\.Z"/, label);
      assert.doesNotMatch(r.stdout, /no engines\.node in this commit/, label);
    }
    // A missing floor never excuses an unreadable Node.
    const garbled = runToolchainStep(tmp, { nodeVersion: 'not-a-version', pkg: JSON.stringify({ name: 'website' }) });
    assert.equal(garbled.status, 17, garbled.stdout + garbled.stderr);
    assert.match(garbled.stderr, /cannot read this box's Node version/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('E: the status file records the floor the last attempt checked — "unchecked" when the commit declared none — and carries it', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    const t1 = tick(b, T0);
    assert.equal(t1.r.status, 0, t1.r.stdout + t1.r.stderr);
    const s1 = readStatus(t1.statusFile);
    assert.equal(s1.result, 'deployed');
    assert.equal(s1.nodeFloor, '20.9.0');

    // origin/main moves to a commit with no engines.node (a revert of PR 7013).
    const up = path.join(b.tmp, 'up-incident');
    git(up, 'pull', '-q', 'origin', 'main');
    fs.writeFileSync(path.join(up, 'app.txt'), 'v3\n');
    git(up, 'add', '-A');
    git(up, 'commit', '-q', '-m', 'v3');
    git(up, 'push', '-q', 'origin', 'main');
    const t2 = tick(b, T0 + 300, { STUB_NO_ENGINES: '1' });
    assert.equal(t2.r.status, 0, t2.r.stdout + t2.r.stderr);
    const s2 = readStatus(t2.statusFile);
    assert.equal(s2.result, 'deployed');
    assert.equal(s2.nodeFloor, 'unchecked');
    const { readLastPullDeploy } = require('../website/app/lib/pull-deploy-status');
    assert.equal(readLastPullDeploy({ filePath: t2.statusFile }).nodeFloor, 'unchecked');

    // Nothing to do: no attempt ran, the last attempt's floor is carried.
    const t3 = tick(b, T0 + 600);
    assert.equal(t3.r.status, 0, t3.r.stdout + t3.r.stderr);
    const s3 = readStatus(t3.statusFile);
    assert.equal(s3.result, 'up-to-date');
    assert.equal(s3.nodeFloor, 'unchecked');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

// ── N2 (review of PR 6994): the OnFailure line carries the streak forward ───
// The safety net's line was {consecutiveFailures:null, no serving, no built}:
// a killed run made the status forget which commit production serves and
// how long deploys had been failing.

const onFailureSeed = (fields) => JSON.stringify({
  at: '2026-10-25T06:00:00Z', before: 'a'.repeat(40), after: 'b'.repeat(40), result: 'failed', reason: 'x',
  consecutiveFailures: 0, firstFailedAt: '', run: 'older-run', built: '', serving: '', ...fields,
});

test('N2: the OnFailure line extends the failure streak and carries serving, built and the deploy toolchain from the previous line', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-n2-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    const S = 'c'.repeat(40);
    const B = 'd'.repeat(40);
    const cases = [
      // [label, previous line fields, expected count, expected firstFailedAt ('now' = this append's own "at")]
      ['after two failures', { result: 'failed', consecutiveFailures: 2, firstFailedAt: '2026-10-25T05:00:00Z' }, 3, '2026-10-25T05:00:00Z'],
      ['after a held tick', { result: 'backoff', consecutiveFailures: 1, firstFailedAt: '2026-10-25T05:30:00Z' }, 2, '2026-10-25T05:30:00Z'],
      ['after a success', { result: 'deployed', consecutiveFailures: 0, firstFailedAt: '' }, 1, 'now'],
      ['after an older OnFailure line (count null)', { result: 'failed', consecutiveFailures: null, firstFailedAt: '2026-10-25T04:00:00Z' }, 2, '2026-10-25T04:00:00Z'],
      ['after a line with no count at all', { result: 'up-to-date', consecutiveFailures: undefined, firstFailedAt: undefined }, 1, 'now'],
    ];
    for (const [label, prev, count, first] of cases) {
      fs.writeFileSync(statusFile, onFailureSeed({ serving: S, built: B, deployNode: 'v22.22.2', deployNpm: '10.9.7', ...prev }) + '\n');
      const r = runOnFailure(tmp, statusFile, { invocationId: 'killed-run', result: 'timeout' });
      assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`);
      const { lines, last } = lastLineOf(statusFile);
      assert.equal(lines.length, 2, `${label}: appended`);
      assert.equal(last.result, 'failed', label);
      assert.match(last.reason, /killed before it could record its own status/, label);
      assert.equal(last.consecutiveFailures, count, label);
      assert.equal(last.firstFailedAt, first === 'now' ? last.at : first, label);
      assert.equal(last.serving, S, `${label}: production is still on the last verified commit`);
      assert.equal(last.built, B, label);
      assert.equal(last.deployNode, 'v22.22.2', label);
      assert.equal(last.deployNpm, '10.9.7', label);
      // The readers see it too.
      const { readLastPullDeploy } = require('../website/app/lib/pull-deploy-status');
      const pub = readLastPullDeploy({ filePath: statusFile });
      assert.equal(pub.consecutiveFailures, count, label);
      assert.equal(pub.servingCommit, S, label);
      assert.equal(pub.builtCommit, B, label);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N2: the OnFailure line carries only well-formed values — never splices the previous line\'s text into its JSON', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onfailure-n2-'));
  try {
    const statusFile = path.join(tmp, 'status.json');
    fs.writeFileSync(statusFile, onFailureSeed({
      result: 'failed', consecutiveFailures: 4, firstFailedAt: '2026-10-25T05:00:00Z\\","evil":"1',
      serving: 'not-a-sha\\","evil":"2', built: 'abc', deployNode: 'v22", "evil":"3', deployNpm: '10.9.7 PATH=/x',
    }) + '\n');
    const r = runOnFailure(tmp, statusFile, { invocationId: 'killed-run', result: 'signal' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const { last } = lastLineOf(statusFile); // parses: nothing was spliced in
    assert.equal('evil' in last, false);
    assert.equal(last.consecutiveFailures, 5);
    assert.equal(last.firstFailedAt, last.at, 'an unreadable first-failure time restarts at this one, never copied');
    assert.equal(last.serving, '');
    assert.equal(last.built, '');
    assert.equal(last.deployNode, '');
    assert.equal(last.deployNpm, '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('N2: a tick after a killed run continues the streak the OnFailure line carried, and still knows what is serving', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'deterministic failure\n');
    const t1 = tick(b, T0, { INVOCATION_ID: 'run-1' });
    assert.equal(t1.r.status, 1, t1.r.stdout + t1.r.stderr);
    // Run 2 is killed mid-build: it never writes; systemd runs the safety net.
    const of = runOnFailure(b.tmp, t1.statusFile, { invocationId: 'run-2', result: 'timeout' });
    assert.equal(of.status, 0, of.stdout + of.stderr);
    const killed = readStatus(t1.statusFile);
    assert.equal(killed.consecutiveFailures, 2);
    assert.equal(killed.serving, b.v1);
    // Run 3 (held: one attempt recorded, its retry not yet due).
    const t3 = tick(b, T0 + 10, { INVOCATION_ID: 'run-3' });
    assert.equal(t3.r.status, 75, t3.r.stdout + t3.r.stderr);
    const s3 = readStatus(t3.statusFile);
    assert.equal(s3.result, 'backoff');
    assert.equal(s3.consecutiveFailures, 2);
    assert.equal(s3.firstFailedAt, readStatus(t1.statusFile).firstFailedAt);
    assert.equal(s3.serving, b.v1, 'the kill did not make the status forget what production serves');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

// ── N1 (review of PR 6994): a held tick does the cheap check ────────────────
// A held tick ran nothing, so after a manual deploy or a fix the status read
// "backoff" for up to an hour while production served the target. A held
// tick now reads the build marker and, only when that is the target, asks
// the public /api/platform-status (one request). Both the target: "deployed"
// (verified), the attempt record cleared, no rebuild. Anything else: held.

/** A tick whose `curl` is FAKE_HEALTH_CURL answering `{"commit": live}` (null: an empty body). */
function heldTick(b, clock, live, extra = {}) {
  const env = onBoxEnv(b.tmp, {});
  return tick(b, clock, {
    PATH: env.PATH,
    FAKE_PLATFORM_STATUS: live === null ? '' : JSON.stringify({ product: 'gatetest', commit: live, lastPullDeploy: { result: 'backoff' } }),
    FAKE_CURL_ARGV_LOG: path.join(b.tmp, 'curl-argv'),
    ...extra,
  });
}
const curlCalls = (b) => (fs.existsSync(path.join(b.tmp, 'curl-argv')) ? fs.readFileSync(path.join(b.tmp, 'curl-argv'), 'utf8').trim().split('\n') : []);

test('N1: a held tick whose build marker AND public commit are the target records "deployed" (verified), clears the attempt record, and rebuilds nothing', { skip: SKIP_REAL_RUN }, () => {
  const b = makeIncidentBox();
  try {
    fs.writeFileSync(b.failFlag, 'deterministic failure\n');
    const t1 = tick(b, T0);
    assert.equal(t1.r.status, 1, t1.r.stdout + t1.r.stderr);
    assert.notEqual(attemptRecord(b), null);
    // An operator deploys v2 by hand: the build on disk is v2 and the site serves it.
    fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${b.v2}\n`);
    const t2 = heldTick(b, T0 + 10, b.v2, { PULL_DEPLOY_PUBLIC_HOST: 'staging.example.invalid' });
    assert.equal(t2.r.status, 0, t2.r.stdout + t2.r.stderr);
    assert.equal(deployCalls(b).length, 1, 'no rebuild, no deploy-on-box.sh');
    const s2 = readStatus(t2.statusFile);
    assert.equal(s2.result, 'deployed');
    assert.match(s2.reason, /^verified while held: /);
    assert.equal(s2.serving, b.v2);
    assert.equal(s2.built, b.v2);
    assert.equal(s2.consecutiveFailures, 0);
    assert.equal(s2.firstFailedAt, '');
    assert.equal(s2.attempts, 0);
    assert.equal(s2.nextRetryAt, '');
    assert.equal(s2.step, '');
    assert.equal(s2.logTail, '');
    assert.equal(attemptRecord(b), null, 'the attempt record is cleared');
    assert.deepEqual(curlCalls(b).length, 1, 'one request');
    assert.match(curlCalls(b)[0], /https:\/\/staging\.example\.invalid\/api\/platform-status/, 'the same public host deploy-on-box.sh probes');
    // The next tick: up to date, nothing run.
    const t3 = tick(b, T0 + 20);
    assert.equal(t3.r.status, 0, t3.r.stdout + t3.r.stderr);
    assert.equal(readStatus(t3.statusFile).result, 'up-to-date');
    assert.equal(deployCalls(b).length, 1);
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('N1 controls: a held tick stays held when the public site reports another commit, cannot be read, or the build marker is not the target (then the site is not even asked)', { skip: SKIP_REAL_RUN }, () => {
  for (const [label, marker, live, asks] of [
    ['site serves the old commit', 'v2', 'v1', true],
    ['site unreadable', 'v2', null, true],
    ['build on disk is the old commit', 'v1', 'v2', false],
  ]) {
    const b = makeIncidentBox();
    try {
      fs.writeFileSync(b.failFlag, 'deterministic failure\n');
      assert.equal(tick(b, T0).r.status, 1, label);
      const before = attemptRecord(b);
      fs.writeFileSync(path.join(b.box, 'website', '.next', 'GATETEST_BUILT_COMMIT'), `${b[marker]}\n`);
      const t = heldTick(b, T0 + 10, live === null ? null : b[live]);
      assert.equal(t.r.status, 75, `${label}: ${t.r.stdout}${t.r.stderr}`);
      const s = readStatus(t.statusFile);
      assert.equal(s.result, 'backoff', label);
      assert.equal(s.consecutiveFailures, 1, label);
      assert.equal(s.serving, b.v1, label);
      assert.match(s.reason, /^holding: 1 failed deploy attempt\(s\) at /, label);
      assert.deepEqual(attemptRecord(b), before, `${label}: the attempt record is untouched`);
      assert.equal(deployCalls(b).length, 1, label);
      assert.equal(curlCalls(b).length, asks ? 1 : 0, label);
    } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
  }
});
