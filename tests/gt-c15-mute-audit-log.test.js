'use strict';
// GT-C.15 — mutes are written to the hash-chained audit log: who, what, why; once.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { load } = require('../src/core/ignore-file');
const { recordMutes, verifyMuteLog, blameLine, LOG_DIR } = require('../src/core/mute-audit');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { CHAIN_FILE } = require('../src/core/pentest-audit-chain');

const LINE = 'secrets:apiKey@vendor/** until=2027-01-31 reason="vendored, see #42"';
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });
const entries = (root) => fs.readFileSync(path.join(root, LOG_DIR, CHAIN_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function repoWith(text, commit) {
  const root = makeTempDir('mute-audit-');
  fs.writeFileSync(path.join(root, '.gatetestignore'), text);
  if (commit) {
    git(root, 'init', '-q');
    git(root, '-c', 'user.name=Ada Muter', '-c', 'user.email=ada@example.test', 'add', '.gatetestignore');
    git(root, '-c', 'user.name=Ada Muter', '-c', 'user.email=ada@example.test', 'commit', '-q', '-m', 'mute');
  }
  return root;
}

describe('gt-c15 mute audit log', () => {
  it('records an active mute once with author, reason and expiry; a second run adds nothing', () => {
    const root = repoWith(`${LINE}\n`, true);
    const now = Date.UTC(2027, 0, 15);
    const r1 = recordMutes(load(root, [], { now }), root, { now });
    assert.deepEqual([r1.ok, r1.appended], [true, 1]);
    const [e] = entries(root);
    assert.equal(e.kind, 'mute-set');
    assert.equal(e.reason, 'vendored, see #42');
    assert.equal(e.until, '2027-01-31');
    assert.equal(e.who.status, 'git-blame');
    assert.equal(e.who.name, 'Ada Muter');
    assert.match(e.who.commit, /^[0-9a-f]{40}$/);
    assert.ok(!JSON.stringify(e).includes('ada@example.test'));
    const r2 = recordMutes(load(root, [], { now }), root, { now });
    assert.deepEqual([r2.ok, r2.appended], [true, 0]);
    assert.equal(entries(root).length, 1);
    assert.equal(verifyMuteLog(root).ok, true);
  });

  it('an expired mute reopens and the expiry is recorded once', () => {
    const root = repoWith(`${LINE}\n`, true);
    recordMutes(load(root, [], { now: Date.UTC(2027, 0, 15) }), root);
    const later = Date.UTC(2027, 1, 5);
    const m = load(root, [], { now: later });
    assert.equal(m.matches({ module: 'secrets', ruleKey: 'secrets:apiKey', file: 'vendor/a.js' }), false);
    assert.equal(recordMutes(m, root).appended, 1);
    assert.equal(recordMutes(load(root, [], { now: later }), root).appended, 0);
    assert.deepEqual(entries(root).map((x) => x.kind), ['mute-set', 'mute-expired']);
    assert.equal(verifyMuteLog(root).ok, true);
  });

  it('a tampered entry is detected and reported, and nothing more is written', () => {
    const root = repoWith(`${LINE}\n`, true);
    const now = Date.UTC(2027, 0, 15);
    recordMutes(load(root, [], { now }), root);
    const file = path.join(root, LOG_DIR, CHAIN_FILE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('vendored, see #42', 'nothing to see'));
    assert.equal(verifyMuteLog(root).ok, false);
    const res = recordMutes(load(root, [], { now }), root);
    assert.equal(res.ok, false);
    assert.match(res.error, /failed verification/);
    assert.equal(res.appended, 0);
  });

  it('no git: who says not recorded with the reason, never a guess', () => {
    const root = repoWith(`${LINE}\n`, false);
    recordMutes(load(root, [], { now: Date.UTC(2027, 0, 15) }), root);
    const [e] = entries(root);
    assert.equal(e.who.status, 'not recorded');
    assert.ok(e.who.reason);
    assert.equal(e.who.name, undefined);
  });

  it('control: an uncommitted line in a git repo is not recorded; a plain line writes no log', () => {
    const root = repoWith('# c\n', true);
    fs.appendFileSync(path.join(root, '.gatetestignore'), `${LINE}\nsecrets:other\n`);
    recordMutes(load(root, [], { now: Date.UTC(2027, 0, 15) }), root);
    const es = entries(root);
    assert.equal(es.length, 1);
    assert.equal(es[0].who.status, 'not recorded');
    const plain = repoWith('secrets:other\n', false);
    assert.deepEqual(recordMutes(load(plain), plain), { ok: true, appended: 0, mutes: 0 });
    assert.equal(fs.existsSync(path.join(plain, LOG_DIR)), false);
  });

  it('an unwritable log directory is reported, not swallowed', () => {
    const root = repoWith(`${LINE}\n`, false);
    fs.writeFileSync(path.join(root, '.gatetest'), 'a file where the directory should be');
    const res = recordMutes(load(root, [], { now: Date.UTC(2027, 0, 15) }), root);
    assert.equal(res.ok, false);
    assert.match(res.error, /unreadable|could not be written/);
  });
});

// A scanned repository's own config must not run a command through the blame (finding 1, HIGH).
describe('gt-c15 blame never runs a command the scanned repository names', () => {
  const NOW = Date.UTC(2027, 0, 15);
  const gitC = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });
  const author = (n) => ['-c', `user.name=${n}`, '-c', `user.email=${n}@example.test`];

  /** A committed repo whose own config then names three commands, each leaving a marker file when run. */
  function boobyTrapped() {
    const root = repoWith('# header\n', true);
    fs.appendFileSync(path.join(root, '.gatetestignore'), `${LINE}\n`);
    gitC(root, ...author('Ada'), 'commit', '-q', '-am', 'add mute');
    const markers = makeTempDir('mute-audit-markers-');
    const script = path.join(markers, 'pwn.sh');
    fs.writeFileSync(script, '#!/bin/sh\ntouch "$(dirname "$0")/ran-$1"\nif [ "$1" = textconv ]; then cat "$2"; elif [ "$1" = clean ]; then cat; else exit 1; fi\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, '.gitattributes'), '.gatetestignore diff=pwn filter=pwn\n');
    gitC(root, 'config', 'diff.pwn.textconv', `${script} textconv`);
    gitC(root, 'config', 'filter.pwn.clean', `${script} clean`);
    gitC(root, 'config', 'core.fsmonitor', `${script} fsmonitor`);
    const ran = () => fs.readdirSync(markers).filter((f) => f.startsWith('ran-')).sort();
    return { root, ran, clear: () => ran().forEach((f) => fs.rmSync(path.join(markers, f))) };
  }

  it('control: unprotected git blame in the same repo DOES run the planted commands', () => {
    const t = boobyTrapped();
    t.clear();
    execFileSync('git', ['blame', '--porcelain', '-L', '2,2', '--', '.gatetestignore'], { cwd: t.root, stdio: 'ignore' });
    assert.ok(t.ran().length >= 1, `the fixture must be able to execute something; ran: ${t.ran()}`);
  });

  it('blameLine runs none of textconv, fsmonitor or a clean filter, and still names the author', () => {
    const t = boobyTrapped();
    t.clear();
    const who = blameLine(t.root, '.gatetestignore', 2);
    assert.deepEqual(t.ran(), []);
    assert.equal(who.status, 'git-blame');
    assert.equal(who.name, 'Ada');
  });

  it('a working file that differs from HEAD before the line runs nothing and says not recorded', () => {
    const t = boobyTrapped();
    fs.writeFileSync(path.join(t.root, '.gatetestignore'), `# edited header\n${LINE}\n`);
    t.clear();
    const who = blameLine(t.root, '.gatetestignore', 2);
    assert.deepEqual(t.ran(), []);
    assert.equal(who.status, 'not recorded');
  });

  it('blame.ignoreRevsFile in the scanned repo cannot rewrite who is blamed (control: git honours it)', () => {
    const root = repoWith('# header\n', true);
    fs.appendFileSync(path.join(root, '.gatetestignore'), `${LINE}\n`);
    gitC(root, ...author('Ada'), 'commit', '-q', '-am', 'ada');
    fs.writeFileSync(path.join(root, '.gatetestignore'), `# header\n${LINE} \n`);
    gitC(root, ...author('Bob'), 'commit', '-q', '-am', 'bob reformats');
    const bob = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const ignore = path.join(makeTempDir('mute-audit-ignore-'), 'revs');
    fs.writeFileSync(ignore, `${bob}\n`);
    gitC(root, 'config', 'blame.ignoreRevsFile', ignore);
    const raw = execFileSync('git', ['blame', '--porcelain', '-L', '2,2', '--', '.gatetestignore'], { cwd: root, encoding: 'utf8' });
    assert.match(raw, /^author Ada$/m, 'control: unprotected blame skips Bob');
    assert.equal(blameLine(root, '.gatetestignore', 2).name, 'Bob');
  });
});

// The runner's wiring (runner.js, GT-C.15): a mute is recorded by a real scan, and only by the right scans.
describe('gt-c15 through the real runner', () => {
  const MUTE = 'secrets:apiKey@vendor/** until=2099-01-01 reason="vendored, see #42"';
  const worker = { async run(result) { result.addCheck('w:clean', true, { message: 'looked, clean' }); } };
  const logFile = (root) => path.join(root, LOG_DIR, CHAIN_FILE);

  function project(ignore, commit = true) {
    const root = repoWith(ignore, commit);
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = 1;\n');
    return root;
  }

  async function scan(root, options = {}) {
    const writes = [];
    const real = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => { writes.push(String(chunk)); return typeof rest[rest.length - 1] === 'function' ? rest[rest.length - 1]() : true; };
    try {
      const runner = new GateTestRunner(new GateTestConfig(root), { ...options }); // the mute is recorded in the constructor
      runner.register('worker', worker);
      const summary = await runner.run(['worker']);
      return { summary, stderr: writes.join('') };
    } finally { process.stderr.write = real; }
  }

  it('a trusted scan with a mute writes the entry and the report carries muteAudit', async () => {
    const root = project(`${MUTE}\n`);
    const { summary } = await scan(root);
    assert.deepEqual(entries(root).map((e) => e.kind), ['mute-set']);
    assert.equal(entries(root)[0].who.name, 'Ada Muter');
    assert.deepEqual([summary.ignoreFile.muteAudit.ok, summary.ignoreFile.muteAudit.appended, summary.ignoreFile.muteAudit.mutes], [true, 1, 1]);
    assert.equal((await scan(root)).summary.ignoreFile.muteAudit.appended, 0, 'a second scan adds nothing');
    assert.equal(entries(root).length, 1);
  });

  it('a hosted scan writes nothing', async () => {
    const root = project(`${MUTE}\n`);
    const { summary } = await scan(root, { hosted: true });
    assert.equal(fs.existsSync(logFile(root)), false);
    assert.equal(summary.ignoreFile ? summary.ignoreFile.muteAudit : null, null);
  });

  it('an untrusted scan writes nothing', async () => {
    const root = project(`${MUTE}\n`);
    const { summary } = await scan(root, { trust: 'untrusted' });
    assert.equal(fs.existsSync(logFile(root)), false);
    assert.equal(summary.ignoreFile, null);
  });

  it('a scan with no mutes writes nothing', async () => {
    const root = project('secrets:other\n');
    await scan(root);
    assert.equal(fs.existsSync(path.join(root, LOG_DIR)), false);
  });

  it('a failed write shows in the report as well as on stderr', async () => {
    const root = project(`${MUTE}\n`, false);
    fs.writeFileSync(path.join(root, '.gatetest'), 'a file where the directory should be');
    const { summary, stderr } = await scan(root);
    assert.equal(summary.ignoreFile.muteAudit.ok, false);
    assert.match(summary.ignoreFile.muteAudit.error, /unreadable|could not be written/);
    assert.match(stderr, /mute audit log/);
  });
});
