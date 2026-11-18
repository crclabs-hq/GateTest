'use strict';
/**
 * scripts/ops/trainer-dated-reports.sh: the nightly trainer publish never
 * rewrites a dated report main already has (PR 7017, 2026-11-16).
 *
 * The rolling branch carried main's 2026-10-25 reports back as a same-day
 * rerun's copies every night, and the three tests that pin those reports went
 * red on the trainer PR. Control pairs: an unmerged night is still carried
 * and tonight's new file is still written.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ops', 'trainer-dated-reports.sh');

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

describe('trainer-dated-reports.sh', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-trainer-dated-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.invalid');
    git(dir, 'config', 'user.name', 't');
    git(dir, 'config', 'commit.gpgsign', 'false');
    // main has the 03:03 run of 2026-10-25.
    write(dir, 'docs/trainer/2026-10-25-hacker-news.json', '{"generatedAt":"2026-10-25T03:03:43Z"}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'main');
    // The rolling branch holds the 13:13 rerun of the same day and one unmerged night.
    git(dir, 'checkout', '-q', '-b', 'rolling');
    write(dir, 'docs/trainer/2026-10-25-hacker-news.json', '{"generatedAt":"2026-10-25T13:13:02Z"}\n');
    write(dir, 'docs/trainer/2026-11-15-hacker-news.json', '{"generatedAt":"2026-11-15T03:00:00Z"}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'rolling');
    // The publish rebuilds from main.
    git(dir, 'checkout', '-q', '-B', 'flywheel', 'main');
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('carry: a dated report main already has stays as main has it', () => {
    const r = run(dir, 'carry', 'rolling', 'docs/trainer/');
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(dir, 'docs/trainer/2026-10-25-hacker-news.json'), /03:03:43/);
  });

  it('CONTROL carry: an unmerged night is still carried forward', () => {
    const r = run(dir, 'carry', 'rolling', 'docs/trainer/');
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(dir, 'docs/trainer/2026-11-15-hacker-news.json'), /2026-11-15/);
    assert.match(r.stdout, /carried forward 1 unmerged report file/);
  });

  it('place: a second run on a date main already has does not rewrite that report', () => {
    write(dir, 'src.json', '{"generatedAt":"2026-10-25T13:13:02Z"}\n');
    const r = run(dir, 'place', 'src.json', 'docs/trainer/2026-10-25-hacker-news.json');
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(dir, 'docs/trainer/2026-10-25-hacker-news.json'), /03:03:43/);
    assert.match(r.stdout, /kept docs\/trainer\/2026-10-25-hacker-news\.json/);
  });

  it('CONTROL place: tonight\'s report is written, and a rerun before merge may replace it', () => {
    write(dir, 'src.json', 'first\n');
    assert.equal(run(dir, 'place', 'src.json', 'docs/trainer/2026-11-16-hacker-news.json').status, 0);
    assert.equal(read(dir, 'docs/trainer/2026-11-16-hacker-news.json'), 'first\n');
    write(dir, 'src.json', 'second\n');
    assert.equal(run(dir, 'place', 'src.json', 'docs/trainer/2026-11-16-hacker-news.json').status, 0);
    assert.equal(read(dir, 'docs/trainer/2026-11-16-hacker-news.json'), 'second\n');
  });

  it('carry: a night main lacks is carried even when main holds a near-identical file the rolling ref lacks', () => {
    // Review of 9996c1cc (B1): git's rename detection paired main's file with the unmerged night,
    // so --diff-filter=A dropped that night with no message.
    write(dir, 'docs/trainer/2026-11-14-hacker-news.json', '{"generatedAt":"2026-11-15T03:00:00Z"}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'main gains a night the rolling branch lacks');
    const r = run(dir, 'carry', 'rolling', 'docs/trainer/');
    assert.equal(r.status, 0, r.stderr);
    assert.match(read(dir, 'docs/trainer/2026-11-15-hacker-news.json'), /2026-11-15/);
    assert.match(r.stdout, /carried forward 1 unmerged report file/);
  });

  it('carry: a rolling ref that does not resolve fails loudly, never "carried forward 0"', () => {
    // Review of 9996c1cc (B2): the list came from a process substitution, so a failing git diff was ignored.
    const r = run(dir, 'carry', 'no-such-ref', 'docs/trainer/');
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(r.stdout, /carried forward/);
    assert.match(r.stderr, /no-such-ref/);
  });

  it('bad arguments exit 2', () => {
    assert.equal(run(dir, 'carry', 'rolling').status, 2);
    assert.equal(run(dir, 'move', 'a', 'b').status, 2);
  });
});

describe('both trainer workflows publish through the script', () => {
  for (const rel of ['.gluecron/workflows/trainer-nightly.yml', '.github/workflows/trainer-nightly.yml']) {
    it(`${rel}: no whole-directory checkout of the rolling branch, no bare cp into docs/trainer`, () => {
      const code = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
      assert.doesNotMatch(code, /git checkout FETCH_HEAD -- docs\/trainer/);
      assert.doesNotMatch(code, /^\s*cp [^\n]*docs\/trainer\//m);
      assert.match(code, /trainer-dated-reports\.sh/);
      assert.match(code, /(?:trainer-dated-reports\.sh|"\$DATED") carry FETCH_HEAD docs\/trainer\//);
    });
  }
});
