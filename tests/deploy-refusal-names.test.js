// =============================================================================
// A refused deploy names what blocked it (2026-11-02)
// =============================================================================
// Production pull-deploy failed 50 times with "deploy-on-box.sh exited 11 at
// step sync" - unexpected tracked changes on the box - and nothing outside the
// box said WHICH files (port 22 is closed by design). deploy-on-box.sh now
// prints `[deploy] refused: ...` with the offending paths (max five, each
// checked against a safe charset and length, the rest as "+N more");
// pull-deploy.sh re-validates that line before it joins the status reason; the
// public reader re-validates once more. Also pinned: a mode-only change (an
// installer's chmod 755 on a file tracked 644 - the likely 2026-11-02 cause)
// does not refuse, and every file an installer chmods is tracked executable.
// =============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-on-box.sh'), 'utf8').replace(/\r\n/g, '\n');
const MARK = '# --- end of sync phase ---';
const HAVE_BASH = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;
const SKIP = !HAVE_BASH && 'bash not available';

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// A clean box on main with `n` tracked files, origin == box.
function cleanBox(n = 8) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-refusal-'));
  const origin = path.join(tmp, 'origin.git');
  const box = path.join(tmp, 'box');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, box);
  git(box, 'config', 'user.email', 't@example.invalid');
  git(box, 'config', 'user.name', 't');
  for (let i = 1; i <= n; i += 1) fs.writeFileSync(path.join(box, `f${i}.txt`), 'v1\n');
  fs.writeFileSync(path.join(box, 'run.sh'), '#!/bin/sh\n');
  git(box, 'add', '-A'); git(box, 'commit', '-q', '-m', 'v1'); git(box, 'push', '-q', 'origin', 'main');
  return { tmp, box };
}

function syncPhase(box) {
  const idx = SCRIPT.indexOf(MARK);
  assert.ok(idx > 0, 'deploy-on-box.sh must carry the end-of-sync-phase marker');
  return spawnSync('bash', ['-s'], { input: SCRIPT.slice(0, idx), cwd: box, encoding: 'utf8', env: { ...process.env, GATETEST_APP_DIR: box } });
}
const refusedLine = (r) => (r.stdout.split('\n').filter((l) => l.startsWith('[deploy] refused: ')).pop() || '');

test('exit 11 names the offending tracked files on a [deploy] refused: line', { skip: SKIP }, () => {
  const { tmp, box } = cleanBox();
  try {
    fs.writeFileSync(path.join(box, 'f2.txt'), 'hand edit\n');
    fs.writeFileSync(path.join(box, 'f1.txt'), 'hand edit\n');
    const r = syncPhase(box);
    assert.equal(r.status, 11, r.stdout + r.stderr);
    assert.equal(refusedLine(r), '[deploy] refused: unexpected tracked changes: f1.txt, f2.txt');
    assert.doesNotMatch(r.stdout, /hand edit/, 'paths only, never contents');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('control: a clean box passes the same guard', { skip: SKIP }, () => {
  const { tmp, box } = cleanBox();
  try {
    const r = syncPhase(box);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(refusedLine(r), '');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('more than five paths: five are named, the rest are counted', { skip: SKIP }, () => {
  const { tmp, box } = cleanBox(8);
  try {
    for (let i = 1; i <= 8; i += 1) fs.writeFileSync(path.join(box, `f${i}.txt`), 'edit\n');
    const r = syncPhase(box);
    assert.equal(r.status, 11, r.stdout + r.stderr);
    assert.equal(refusedLine(r), '[deploy] refused: unexpected tracked changes: f1.txt, f2.txt, f3.txt, f4.txt, f5.txt, +3 more');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a path with $, a quote or a length over 120 is shown as (unsafe-name), never echoed', { skip: SKIP }, () => {
  const { tmp, box } = cleanBox(0);
  try {
    const names = ['a$HOME.txt', 'q"x.txt', `${'L'.repeat(130)}.txt`, 'sp ace.txt'];
    for (const n of names) {
      fs.writeFileSync(path.join(box, n), 'v1\n');
    }
    git(box, 'add', '-A'); git(box, 'commit', '-q', '-m', 'odd names'); git(box, 'push', '-q', 'origin', 'main');
    for (const n of names) fs.writeFileSync(path.join(box, n), 'edit\n');
    const r = syncPhase(box);
    assert.equal(r.status, 11, r.stdout + r.stderr);
    const line = refusedLine(r);
    assert.match(line, /^\[deploy\] refused: unexpected tracked changes: [A-Za-z0-9._/@+(), -]+$/);
    assert.match(line, /\(unsafe-name\)/);
    assert.doesNotMatch(line, /\$|"|LLLL|HOME/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('exit 10 names the branch; an unsafe branch name is not echoed', { skip: SKIP }, () => {
  const { tmp, box } = cleanBox(1);
  try {
    git(box, 'checkout', '-q', '-b', 'jarvis/fix-874');
    let r = syncPhase(box);
    assert.equal(r.status, 10, r.stdout + r.stderr);
    assert.equal(refusedLine(r), '[deploy] refused: wrong branch: jarvis/fix-874');
    git(box, 'checkout', '-q', '-b', 'feat/$x');
    r = syncPhase(box);
    assert.equal(r.status, 10, r.stdout + r.stderr);
    assert.equal(refusedLine(r), '[deploy] refused: wrong branch: (unsafe-name)');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a mode-only change (installer chmod) is not an unexpected edit; a content edit beside it still is', { skip: SKIP || process.platform === 'win32' && 'no exec bit on win32' }, () => {
  const { tmp, box } = cleanBox(1);
  try {
    fs.chmodSync(path.join(box, 'run.sh'), 0o755);
    assert.match(git(box, 'status', '--porcelain'), /run\.sh/, 'precondition: git sees the mode change');
    const ok = syncPhase(box);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    fs.chmodSync(path.join(box, 'run.sh'), 0o755);
    fs.writeFileSync(path.join(box, 'f1.txt'), 'edit\n');
    const r = syncPhase(box);
    assert.equal(r.status, 11, r.stdout + r.stderr);
    assert.equal(refusedLine(r), '[deploy] refused: unexpected tracked changes: f1.txt');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('every file an installer chmods 755 is tracked executable (else the chmod dirties the box forever)', () => {
  const dir = path.join(ROOT, 'scripts', 'deploy');
  const targets = new Set();
  for (const f of ['install-pull-deploy.sh', 'install-secrets.sh']) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const vars = {};
    for (const m of text.matchAll(/^([A-Z_]+)="\$APP_DIR\/(scripts\/deploy\/[\w.-]+)"/gm)) vars[m[1]] = m[2];
    for (const m of text.matchAll(/^chmod 755 (.+)$/gm)) {
      for (const tok of m[1].match(/"[^"]+"|\S+/g)) {
        const t = tok.replace(/^"|"$/g, '');
        const direct = /^\$APP_DIR\/(scripts\/deploy\/[\w.-]+)$/.exec(t);
        const viaVar = /^\$\{?([A-Z_]+)\}?$/.exec(t);
        if (direct) targets.add(direct[1]);
        else if (viaVar && vars[viaVar[1]]) targets.add(vars[viaVar[1]]);
      }
    }
  }
  assert.ok(targets.size >= 4, `expected to find the chmod targets, found ${[...targets].join(', ')}`);
  assert.ok(targets.has('scripts/deploy/pull-deploy-onfailure.sh'), 'control: the file that was tracked 644 is found');
  const modes = spawnSync('git', ['ls-files', '-s', ...targets], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(modes.status, 0, modes.stderr);
  const bad = modes.stdout.split('\n').filter((l) => l && !l.startsWith('100755')).map((l) => l.split('\t')[1]);
  assert.deepEqual(bad, [], `track these executable (git update-index --chmod=+x): ${bad.join(' ')}`);
});

// --- the status line, end to end through pull-deploy.sh ---------------------
const {
  SKIP_REAL_RUN, makeIncidentBox, tick, readStatus, T0,
} = require('./helpers/pull-deploy-harness');

const STUB_REFUSER = `#!/usr/bin/env bash
echo "[deploy] step: sync"
# the real sync phase moves the checkout (the box then has the tail parser)
git fetch -q origin main && git reset -q --hard origin/main
printf '%s\\n' "\${STUB_OUT_LINE:-}"
exit "\${STUB_EXIT:-11}"
`;

function boxWithRefuser() {
  const b = makeIncidentBox();
  const up = path.join(b.tmp, 'up-refuser');
  git(b.tmp, 'clone', '-q', b.origin, up);
  git(up, 'config', 'user.email', 't@example.invalid');
  git(up, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(up, 'scripts', 'deploy', 'deploy-on-box.sh'), STUB_REFUSER);
  git(up, 'add', '-A'); git(up, 'commit', '-q', '-m', 'v3 refuser'); git(up, 'push', '-q', 'origin', 'main');
  return b;
}

test('pull-deploy.sh puts the validated refusal into the status reason', { skip: SKIP_REAL_RUN }, () => {
  const b = boxWithRefuser();
  try {
    const t = tick(b, T0, { STUB_OUT_LINE: '[deploy] refused: unexpected tracked changes: website/tsconfig.json, scripts/x.sh, +2 more', STUB_EXIT: '11' });
    assert.equal(t.r.status, 11, t.r.stdout + t.r.stderr);
    const s = readStatus(t.statusFile);
    assert.equal(s.reason, 'deploy-on-box.sh exited 11 at step sync; refused: unexpected tracked changes: website/tsconfig.json, scripts/x.sh, +2 more');
    assert.equal(s.step, 'sync');
  } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
});

test('pull-deploy.sh drops a refusal line that is not the strict shape (injection, wrong kind, secret-shaped)', { skip: SKIP_REAL_RUN }, () => {
  for (const line of [
    '[deploy] refused: unexpected tracked changes: $(whoami) "x"',
    '[deploy] refused: something else: a.txt',
    '[deploy] refused: wrong branch: ' + 'a'.repeat(701),
  ]) {
    const b = boxWithRefuser();
    try {
      const t = tick(b, T0, { STUB_OUT_LINE: line, STUB_EXIT: '11' });
      assert.equal(t.r.status, 11, t.r.stdout + t.r.stderr);
      assert.equal(readStatus(t.statusFile).reason, 'deploy-on-box.sh exited 11 at step sync', line);
    } finally { fs.rmSync(b.tmp, { recursive: true, force: true }); }
  }
});

test('the public reader cuts a refusal clause that is not the strict shape, keeps a valid one', () => {
  const { safeReason } = require('../website/app/lib/pull-deploy-status');
  const ok = 'deploy-on-box.sh exited 11 at step sync; refused: unexpected tracked changes: a/b.json, +3 more';
  assert.equal(safeReason(ok), ok);
  assert.equal(safeReason('deploy-on-box.sh exited 10 at step sync; refused: wrong branch: main2'), 'deploy-on-box.sh exited 10 at step sync; refused: wrong branch: main2');
  assert.equal(safeReason('deploy-on-box.sh exited 1 at step build'), 'deploy-on-box.sh exited 1 at step build');
  for (const bad of [
    'x; refused: unexpected tracked changes: $(id)',
    'x; refused: unexpected tracked changes: "q"',
    'x; refused: other: a.txt',
    `x; refused: wrong branch: ${'a'.repeat(701)}`,
    'x; refused: wrong branch: a\nb',
  ]) assert.equal(safeReason(bad), 'x; refused: (unvalidated, omitted)', bad);
});
