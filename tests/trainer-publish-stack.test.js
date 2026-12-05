'use strict';
/**
 * scripts/ops/trainer-dated-reports.sh carry: the nightly trainer publish
 * never asks the job token to move the rolling branch across a workflow-file
 * change.
 *
 * Flywheel Trainer — Nightly run 39 (2026-11-24, main at 16e1e12) rebuilt
 * flywheel/trainer-report from main and force-pushed it. Since the branch's
 * previous tip (5b28f3d, 2026-11-23) main had changed .github/workflows/
 * publish.yml, wp-plugin.yml and the Merjax estate-probe workflow, so the
 * push changed workflow files and the server refused it: "a workflow token,
 * repository token or app installation cannot change workflow files". Every
 * night after a merge that touches a workflow failed the same way.
 *
 * The trainer-nightly publish step runs `carry` with
 * the previous tip right after `git checkout -B` on main; it then runs
 * `place`, copies the pending dirs, commits and pushes with a lease on that
 * tip. These tests replay that order. Control pairs: with no workflow change
 * on main the branch is still rebuilt from main, and a dated report main holds
 * is still never rewritten.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ops', 'trainer-dated-reports.sh');
const MERJAX_WF_DIR = '.gluecron/workflows'; // retired-ok: literal workflow directory path
const WORKFLOW = path.join(ROOT, MERJAX_WF_DIR, 'trainer-nightly.yml');
const WF_PATH_RE = /^\.(github|gluecron|merjax|forgejo)\/workflows\//; // retired-ok: literal workflow directory path
const GOVERNANCE_PATH_RE = /^(?:AGENTS\.md|CLAUDE\.md|GEMINI\.md|CODEOWNERS|LEDGER\.json|docs\/handoff\/LEDGER\.json|\.githooks\/|packs\/_sdk\/|scripts\/enforce-goal-guardrails\.mjs|scripts\/build-goal-proof\.mjs)$/;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(cwd, rel, body) {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), body);
}

const read = (cwd, rel) => fs.readFileSync(path.join(cwd, rel), 'utf8');

function run(cwd, ...args) {
  return spawnSync('bash', [SCRIPT, ...args], { cwd, encoding: 'utf8' });
}

describe('trainer-dated-reports.sh carry: a workflow change on main since the previous tip', () => {
  let dir;
  let tip;
  let mainSha;

  // main → rolling tip (one unmerged night, plus a same-day rerun of a night
  // main holds) → main moves on → the publish checks out main as the branch.
  function setup({ mainTouchesWorkflow = false, mainTouchesGovernance = null } = {}) {
    write(dir, `${MERJAX_WF_DIR}/estate-probe.yml`, 'name: probe\n');
    write(dir, 'docs/handoff/LEDGER.json', '{"asOf":"2031-11-20"}\n');
    write(dir, 'src/a.js', 'module.exports = 1;\n');
    write(dir, 'docs/trainer/2031-11-20-hacker-news.json', '{"at":"03:03"}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'main');
    git(dir, 'checkout', '-q', '-b', 'rolling');
    write(dir, 'docs/trainer/2031-11-20-hacker-news.json', '{"at":"13:13"}\n');
    write(dir, 'docs/trainer/2031-11-23-pattern-miner.md', 'night 23\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'night 23');
    tip = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    if (mainTouchesWorkflow) write(dir, `${MERJAX_WF_DIR}/estate-probe.yml`, 'name: probe v2\n');
    if (mainTouchesGovernance) write(dir, mainTouchesGovernance, 'updated governance\n');
    write(dir, 'src/a.js', 'module.exports = 2;\n');
    write(dir, 'docs/trainer/2031-11-21-pattern-miner.md', 'merged elsewhere\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'main moves on');
    mainSha = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', '-B', 'flywheel', 'main');
  }

  // The rest of the publish step: place tonight's report, commit.
  function publish() {
    write(dir, 'tonight.md', 'night 24\n');
    const p = run(dir, 'place', 'tonight.md', 'docs/trainer/2031-11-24-pattern-miner.md');
    assert.equal(p.status, 0, p.stderr);
    const p2 = run(dir, 'place', 'tonight.md', 'docs/trainer/2031-11-21-pattern-miner.md');
    assert.equal(p2.status, 0, p2.stderr);
    fs.rmSync(path.join(dir, 'tonight.md'));
    git(dir, 'add', 'docs/trainer/');
    git(dir, 'commit', '-q', '-m', 'chore(trainer): all-8-trainers report 2031-11-24');
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-trainer-stack-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.invalid');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'commit.gpgsign', 'false');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('tonight is stacked on the previous tip, so the push changes no workflow file', () => {
    setup({ mainTouchesWorkflow: true });
    const r = run(dir, 'carry', tip, 'docs/trainer/');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`${MERJAX_WF_DIR.replace('.', '\\.')}/estate-probe\\.yml`));
    assert.match(r.stdout, /stacked on the previous tip/);
    publish();
    assert.equal(git(dir, 'rev-parse', 'HEAD^'), tip);
    const pushed = git(dir, 'diff', '--name-only', tip, 'HEAD').split('\n').sort();
    assert.ok(!pushed.some((f) => WF_PATH_RE.test(f)), pushed.join(', '));
    assert.ok(pushed.includes('docs/trainer/2031-11-24-pattern-miner.md'), pushed.join(', '));
    assert.equal(read(dir, 'docs/trainer/2031-11-23-pattern-miner.md'), 'night 23\n');
  });

  it('stacked, a dated report main holds is still never rewritten', () => {
    setup({ mainTouchesWorkflow: true });
    const r = run(dir, 'carry', tip, 'docs/trainer/');
    assert.equal(r.status, 0, r.stderr);
    publish();
    assert.equal(read(dir, 'docs/trainer/2031-11-20-hacker-news.json'), '{"at":"03:03"}\n');
    assert.equal(read(dir, 'docs/trainer/2031-11-21-pattern-miner.md'), 'merged elsewhere\n');
  });

  it('tonight is stacked on the previous tip when main changed a protected governance path (runs 49-50)', () => {
    for (const protectedPath of [
      'docs/handoff/LEDGER.json',
      'scripts/enforce-goal-guardrails.mjs',
      '.merjax/workflows/ci.yml',
      '.githooks/pre-push',
      'packs/_sdk/pack-contract.js',
    ]) {
      const prevDir = dir;
      const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-trainer-gov-'));
      try {
        dir = sub;
        git(dir, 'init', '-q', '-b', 'main');
        git(dir, 'config', 'user.email', 't@example.invalid');
        git(dir, 'config', 'user.name', 't');
        git(dir, 'config', 'commit.gpgsign', 'false');
        setup({ mainTouchesWorkflow: false, mainTouchesGovernance: protectedPath });
        const r = run(dir, 'carry', tip, 'docs/trainer/');
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /stacked on the previous tip/, `${protectedPath}: ${r.stdout}`);
        publish();
        assert.equal(git(dir, 'rev-parse', 'HEAD^'), tip, `${protectedPath} should stack on rolling tip`);
        const pushed = git(dir, 'diff', '--name-only', tip, 'HEAD').split('\n').sort();
        assert.ok(!pushed.some((f) => WF_PATH_RE.test(f) || GOVERNANCE_PATH_RE.test(f)), `${protectedPath}: ${pushed.join(', ')}`);
        assert.equal(read(dir, 'docs/trainer/2031-11-21-pattern-miner.md'), 'merged elsewhere\n');
      } finally {
        dir = prevDir;
        fs.rmSync(sub, { recursive: true, force: true });
      }
    }
  });

  it('CONTROL: no workflow change on main, so the branch is still rebuilt from main', () => {
    setup({ mainTouchesWorkflow: false });
    const r = run(dir, 'carry', tip, 'docs/trainer/');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /carried forward 1 unmerged report file/);
    publish();
    assert.equal(git(dir, 'rev-parse', 'HEAD^'), mainSha);
    assert.equal(read(dir, 'docs/trainer/2031-11-23-pattern-miner.md'), 'night 23\n');
  });

  it('the publish step carries with the previous tip before it commits and pushes with a lease on it', () => {
    const yml = fs.readFileSync(WORKFLOW, 'utf8');
    const checkout = yml.indexOf('git checkout -q -B "$BRANCH"');
    const carry = yml.indexOf('bash "$DATED" carry FETCH_HEAD docs/trainer/');
    const commit = yml.indexOf('commit -q -m "chore(trainer): all-8-trainers report');
    const push = yml.indexOf('git push --force-with-lease="${BRANCH}:${REMOTE_SHA}"');
    assert.ok(checkout > 0 && carry > checkout && commit > carry && push > commit);
  });
});
