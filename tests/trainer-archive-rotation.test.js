'use strict';
/**
 * scripts/ops/trainer-dated-reports.sh `pack` and the archive-aware `carry`
 * (GT-F.232, Known Issue 181). The nightly publish adds about 16 dated files a
 * night; past 6000 files in the tree the hosted scan judged no PR. `pack`
 * rotates old whole months into docs/trainer/archive/YYYY-MM.tar.gz, byte
 * exact, and `carry` must never bring an archived night back from the rolling
 * branch. Fixtures use the year 2031 so no real report is ever named.
 *
 * Control pairs: the eligible months are archived and the extracted files
 * match; the pinned month and the previous month stay loose; a re-run is a
 * no-op with identical archives; a corrupted verify deletes nothing and exits
 * non-zero; carry skips covered nights and still carries an uncovered one.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ops', 'trainer-dated-reports.sh');
const TODAY = '2031-05-10'; // previous month 2031-04: 2031-01..03 are eligible

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function write(cwd, rel, body) {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), body);
}
const exists = (cwd, rel) => fs.existsSync(path.join(cwd, rel));
const sha = (cwd, rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(cwd, rel))).digest('hex');
function run(cwd, args, env = {}) {
  return spawnSync('bash', [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { ...process.env, TRAINER_PACK_TODAY: TODAY, ...env } });
}
const body = (n) => `report ${n}\n${'line of evidence\n'.repeat(5)}`;

describe('trainer-dated-reports.sh pack', () => {
  let dir;
  const names = [];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainer-pack-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.com');
    git(dir, 'config', 'user.name', 't');
    names.length = 0;
    for (const m of ['2031-01', '2031-02', '2031-03', '2031-04', '2031-05']) {
      for (const d of ['03', '17']) {
        for (const k of ['pattern-miner.md', 'pattern-miner.json']) {
          const rel = `docs/trainer/${m}-${d}-${k}`;
          write(dir, rel, body(rel));
          names.push(rel);
        }
      }
    }
    write(dir, 'docs/trainer/README.md', 'hand written\n');
    // A test pins a 2031-02 report: that whole month must stay loose.
    write(dir, 'tests/pins-a-report.test.js', "require('../docs/trainer/2031-02-17-pattern-miner.json');\n");
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'seed');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('archives exactly the eligible months; the extracted files match the originals', () => {
    const before = Object.fromEntries(names.map((n) => [n, sha(dir, n)]));
    const r = run(dir, ['pack', 'docs/trainer/', 'tests']);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    for (const m of ['2031-01', '2031-03']) {
      assert.ok(exists(dir, `docs/trainer/archive/${m}.tar.gz`), `${m} archived`);
      const x = fs.mkdtempSync(path.join(os.tmpdir(), 'trainer-x-'));
      const t = spawnSync('tar', ['xzf', path.join(dir, `docs/trainer/archive/${m}.tar.gz`), '-C', x]);
      assert.equal(t.status, 0);
      for (const n of names.filter((f) => f.includes(`/${m}-`))) {
        assert.equal(exists(dir, n), false, `${n} left the tree`);
        assert.equal(sha(x, n), before[n], `${n} byte-identical in the archive`);
      }
      fs.rmSync(x, { recursive: true, force: true });
    }
    assert.match(r.stdout, /2 month\(s\) packed, 1 pinned, 2 too recent/);
    assert.ok(exists(dir, 'docs/trainer/README.md'), 'a hand-written file is never packed');
  });

  it('CONTROL: the pinned month, the previous month and the current month stay loose', () => {
    const r = run(dir, ['pack', 'docs/trainer/', 'tests']);
    assert.equal(r.status, 0, r.stderr);
    for (const m of ['2031-02', '2031-04', '2031-05']) {
      assert.equal(exists(dir, `docs/trainer/archive/${m}.tar.gz`), false, `${m} not archived`);
      for (const n of names.filter((f) => f.includes(`/${m}-`))) assert.ok(exists(dir, n), `${n} still loose`);
    }
    assert.match(r.stdout, /left loose 2031-02: a test pins a file in it/);
  });

  it('CONTROL: an unpinned month is packed once the pin goes away (the pin is a real reading of tests/)', () => {
    fs.rmSync(path.join(dir, 'tests/pins-a-report.test.js'));
    const r = run(dir, ['pack', 'docs/trainer/', 'tests']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(exists(dir, 'docs/trainer/archive/2031-02.tar.gz'));
  });

  it('a re-run on the same input is a no-op with byte-identical archives', () => {
    run(dir, ['pack', 'docs/trainer/', 'tests']);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'packed');
    const a = ['2031-01', '2031-03'].map((m) => sha(dir, `docs/trainer/archive/${m}.tar.gz`));
    const r = run(dir, ['pack', 'docs/trainer/', 'tests']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /0 month\(s\) packed/);
    assert.deepEqual(['2031-01', '2031-03'].map((m) => sha(dir, `docs/trainer/archive/${m}.tar.gz`)), a);
    assert.equal(git(dir, 'status', '--porcelain'), '');
  });

  it('two independent packs of the same input give byte-identical tarballs', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'trainer-pack2-'));
    try {
      spawnSync('cp', ['-R', `${dir}/.`, other]);
      git(other, 'config', 'user.email', 'u@example.com'); // a different commit identity and time changes nothing
      git(other, 'commit', '-q', '--allow-empty', '--date', '2040-01-01T00:00:00Z', '-m', 'later');
      run(dir, ['pack', 'docs/trainer/', 'tests']);
      run(other, ['pack', 'docs/trainer/', 'tests']);
      assert.equal(sha(dir, 'docs/trainer/archive/2031-01.tar.gz'), sha(other, 'docs/trainer/archive/2031-01.tar.gz'));
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  it('a corrupted verify deletes nothing, writes no archive and exits non-zero', () => {
    const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'trainer-shim-'));
    try {
      const real = spawnSync('bash', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
      // A tar that extracts correctly, then damages one extracted file.
      fs.writeFileSync(path.join(shim, 'tar'), [
        '#!/usr/bin/env bash',
        `"${real}" "$@" || exit $?`,
        'while [ "$#" -gt 0 ]; do [ "$1" = "-C" ] && X="$2"; shift; done',
        'f="$(find "$X" -type f | head -1)"; echo corrupt >> "$f"',
      ].join('\n'));
      fs.chmodSync(path.join(shim, 'tar'), 0o755);
      const r = run(dir, ['pack', 'docs/trainer/', 'tests'], { PATH: `${shim}:${process.env.PATH}` });
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /ARCHIVE VERIFY FAILED/);
      for (const n of names) assert.ok(exists(dir, n), `${n} survives`);
      assert.equal(exists(dir, 'docs/trainer/archive/2031-01.tar.gz'), false);
    } finally { fs.rmSync(shim, { recursive: true, force: true }); }
  });

  it('a missing tests dir stops the run: nothing is packed or deleted (no pin list is never "nothing pinned")', () => {
    const r = run(dir, ['pack', 'docs/trainer/', 'no-such-tests-dir']);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /tests dir 'no-such-tests-dir' not found/);
    for (const n of names) assert.ok(exists(dir, n), `${n} survives`);
    assert.equal(exists(dir, 'docs/trainer/archive/2031-01.tar.gz'), false);
  });

  it('CONTROL: the same tree with the real tests dir packs (the missing-dir stop is the dir, not the tree)', () => {
    const r = run(dir, ['pack', 'docs/trainer/', 'tests']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(exists(dir, 'docs/trainer/archive/2031-01.tar.gz'));
  });

  it('never rewrites an archive that exists: loose files that match it are removed, the archive is untouched', () => {
    run(dir, ['pack', 'docs/trainer/', 'tests']);
    const before = sha(dir, 'docs/trainer/archive/2031-01.tar.gz');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'packed');
    // The rolling branch resurrects two archived nights, byte-identical.
    for (const n of names.filter((f) => f.includes('/2031-01-03-'))) write(dir, n, body(n));
    const r = run(dir, ['pack', 'docs/trainer/', 'tests']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(sha(dir, 'docs/trainer/archive/2031-01.tar.gz'), before);
    assert.equal(exists(dir, names.find((f) => f.includes('/2031-01-03-'))), false);
  });
});

describe('trainer-dated-reports.sh carry skips what an archive covers', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainer-carry-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@example.com');
    git(dir, 'config', 'user.name', 't');
    write(dir, 'docs/trainer/archive/2031-01.tar.gz', 'monthly archive');
    write(dir, 'docs/trainer/archive/2030-05-28-to-2030-09-30.tar.gz', 'range archive');
    write(dir, 'docs/trainer/2031-04-01-pattern-miner.md', 'main has it');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'main');
    git(dir, 'checkout', '-q', '-b', 'rolling');
    write(dir, 'docs/trainer/2031-01-05-pattern-miner.md', 'archived by month');
    write(dir, 'docs/trainer/2030-07-14-pattern-miner.md', 'archived by range');
    write(dir, 'docs/trainer/2030-09-30-pattern-miner.md', 'range edge');
    write(dir, 'docs/trainer/2030-10-01-pattern-miner.md', 'just past the range');
    write(dir, 'docs/trainer/2031-04-02-pattern-miner.md', 'an unmerged night');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'rolling');
    git(dir, 'checkout', '-q', 'main');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('skips the archived nights, names the count, and still carries the uncovered ones', () => {
    const r = run(dir, ['carry', 'rolling', 'docs/trainer/']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /skipped 3 file\(s\) an archive on main already covers/);
    assert.match(r.stdout, /carried forward 2 unmerged/);
    for (const f of ['2031-01-05', '2030-07-14', '2030-09-30']) assert.equal(exists(dir, `docs/trainer/${f}-pattern-miner.md`), false, f);
    for (const f of ['2031-04-02', '2030-10-01']) assert.ok(exists(dir, `docs/trainer/${f}-pattern-miner.md`), f);
  });
});
