'use strict';
// GT-C.15 — mutes are written to the hash-chained audit log: who, what, why; once.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { load } = require('../src/core/ignore-file');
const { recordMutes, verifyMuteLog, LOG_DIR } = require('../src/core/mute-audit');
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
