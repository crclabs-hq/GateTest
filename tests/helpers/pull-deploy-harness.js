'use strict';
// =============================================================================
// The pull-deploy test harness — tests/pull-deploy.test.js,
// tests/pull-deploy-build.test.js and tests/pull-deploy-followups.test.js
// =============================================================================
// One definition of the throwaway origin + box repositories, the stub
// deploy-on-box.sh scripts, the fake systemctl / curl / node, and the
// runners for pull-deploy.sh, pull-deploy-onfailure.sh and deploy-on-box.sh's
// own blocks. Moved here unchanged from tests/pull-deploy.test.js when the
// review follow-ups (N1, N2, E) got their own file: scripts/run-tests.js
// gives each test file 60 s in all, and that file alone already took
// 51-54 s under the runner.
// =============================================================================

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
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

const attemptRecord = (b) => {
  const f = path.join(b.tmp, 'status.json.attempt');
  if (!fs.existsSync(f)) return null;
  return Object.fromEntries(fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => l.split('=')));
};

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

module.exports = {
  ROOT,
  SCRIPT_PATH,
  HAVE_BASH,
  HAVE_FLOCK,
  SKIP_REAL_RUN,
  NEW_STUB,
  OLD_STUB,
  git,
  makeBoxAtV1,
  advanceOriginLinear,
  rewriteOriginHistory,
  envFor,
  run,
  readStatus,
  markBuilt,
  seedStatus,
  ONFAILURE_PATH,
  FAKE_SYSTEMCTL,
  fakeSystemctlDir,
  runOnFailure,
  olderRunLine,
  lastLineOf,
  INCIDENT_STUB,
  advanceOriginWithIncidentStub,
  makeIncidentBox,
  linkParserDeps,
  T0,
  tick,
  deployCalls,
  ON_BOX_TEXT,
  FAKE_HEALTH_CURL,
  onBoxEnv,
  attemptRecord,
  runToolchainStep,
};
