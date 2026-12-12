'use strict';
// GT-C.15 — the mute audit log's author and its reader cannot be steered by the scanned repository, and a missing
// log is never a pass. Each rule has its control beside it.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { load } = require('../src/core/ignore-file');
const { recordMutes, LOG_DIR } = require('../src/core/mute-audit');
const { blameLines } = require('../src/core/mute-blame');
const { appendChained, verifyChain, recoverTornTail, CHAIN_FILE } = require('../src/core/pentest-audit-chain');
const { main } = require('../src/core/mute-log-cli');

const MUTE = 'secrets:apiKey@vendor/** until=2027-01-31 reason="vendored"';
const NOW = Date.UTC(2027, 0, 15);
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });
const commit = (cwd, name, msg) => {
  git(cwd, 'add', '-A');
  git(cwd, '-c', `user.name=${name}`, '-c', `user.email=${name.toLowerCase()}@example.test`, 'commit', '-q', '-m', msg);
};
const who = (root, file = '.gatetestignore') => blameLines(root, file, [1]).get(1);

describe('gt-c15 trust: monorepo subdirectory', () => {
  it('credits the subdirectory ignore file, not the root ignore file by another author', () => {
    const top = makeTempDir('mute-mono-');
    git(top, 'init', '-q');
    fs.mkdirSync(path.join(top, 'pkg'));
    fs.writeFileSync(path.join(top, '.gatetestignore'), 'other\n');
    commit(top, 'Rootie', 'root ignore');
    fs.writeFileSync(path.join(top, 'pkg', '.gatetestignore'), `${MUTE}\n`);
    commit(top, 'Subby', 'sub ignore');
    assert.equal(who(path.join(top, 'pkg')).name, 'Subby');
    assert.equal(who(top).name, 'Rootie'); // control: the root project is still credited to its own author
  });
});

describe('gt-c15 trust: repo-controlled identity rewrites', () => {
  it('a hostile .mailmap does not rename the credited author (control: no mailmap, same name)', () => {
    const root = makeTempDir('mute-mailmap-');
    git(root, 'init', '-q');
    fs.writeFileSync(path.join(root, '.gatetestignore'), `${MUTE}\n`);
    commit(root, 'Real', 'mute');
    assert.equal(who(root).name, 'Real');
    fs.writeFileSync(path.join(root, '.mailmap'), 'Framed Person <framed@example.test> <real@example.test>\n');
    git(root, 'config', 'mailmap.file', path.join(root, '.mailmap'));
    assert.equal(who(root).name, 'Real');
  });
  it('a grafts file cannot hide the author (control: the real author is found without it)', () => {
    const root = makeTempDir('mute-graft-');
    git(root, 'init', '-q');
    fs.writeFileSync(path.join(root, 'x'), '1');
    commit(root, 'First', 'one');
    fs.writeFileSync(path.join(root, '.gatetestignore'), `${MUTE}\n`);
    commit(root, 'Real', 'mute');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(root, '.git', 'info', 'grafts'), `${head}\n`);
    assert.equal(who(root).name, 'Real');
  });
});

describe('gt-c15 trust: mute-log reader', () => {
  const run = (argv) => { const out = []; const code = main(argv, { log: (m) => out.push(m), error: (m) => out.push(m) }); return { code, text: out.join('\n') }; };

  it('a missing project directory is NOT CHECKED (exit 3), not VERIFIED', () => {
    const r = run(['--project', path.join(os.tmpdir(), 'gt-c15-no-such-dir-xyz')]);
    assert.equal(r.code, 3);
    assert.match(r.text, /NOT CHECKED: the project directory does not exist/);
    assert.doesNotMatch(r.text, /VERIFIED/);
  });
  it('an existing but empty log says so honestly (control: exit 0, VERIFIED (0 entries))', () => {
    const root = makeTempDir('mute-empty-');
    fs.mkdirSync(path.join(root, LOG_DIR), { recursive: true });
    fs.writeFileSync(path.join(root, LOG_DIR, CHAIN_FILE), '');
    const r = run(['--project', root]);
    assert.equal(r.code, 0);
    assert.match(r.text, /log exists, 0 entries/);
  });
  it('--json escapes bidi, C1 and separator characters in the output', () => {
    const root = makeTempDir('mute-json-');
    appendChained({ kind: 'mute-set', id: 'a'.repeat(64), file: '.gatetestignore', line: 1, spec: 's:x', reason: 'a‮b\u0085c d', at: 't', who: { status: 'not recorded', reason: 'x' } }, path.join(root, LOG_DIR));
    const r = run(['--project', root, '--json']);
    assert.doesNotMatch(r.text, new RegExp('[\\u007f-\\u009f\\u200e\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]'));
    assert.equal(JSON.parse(r.text).rows[0].reason, 'a‮b\u0085c d'); // escaped, not lost
  });
  it('an absolute path in a reason is redacted to <project> and ~ (control: other text kept)', () => {
    const root = makeTempDir('mute-path-');
    fs.writeFileSync(path.join(root, '.gatetestignore'), `secrets:k@a/** until=2027-01-31 reason="see ${root}/notes and ${os.homedir()}/x ok"\n`);
    recordMutes(load(root, [], { now: NOW }), root, { now: NOW });
    const raw = fs.readFileSync(path.join(root, LOG_DIR, CHAIN_FILE), 'utf8');
    assert.ok(!raw.includes(root) && !raw.includes(os.homedir()), raw);
    assert.match(raw, /see <project>\/notes and ~\/x ok/);
  });
});

describe('gt-c15 trust: torn tail recovery', () => {
  const seed = () => {
    const dir = path.join(makeTempDir('mute-torn-'), LOG_DIR);
    appendChained({ kind: 'mute-set', id: '1' }, dir);
    appendChained({ kind: 'mute-set', id: '2' }, dir);
    return dir;
  };
  it('a partial last line is flagged recoverable, repaired only on request, kept aside and logged', () => {
    const dir = seed();
    const file = path.join(dir, CHAIN_FILE);
    fs.appendFileSync(file, '{"kind":"mute-set","id":"3","seq":2,"pr');
    const bad = verifyChain(dir);
    assert.deepEqual([bad.ok, bad.recoverable], [false, true]);
    assert.throws(() => appendChained({ kind: 'x' }, dir)); // never silently repaired by an append
    const r = recoverTornTail(dir);
    assert.equal(r.recovered, true);
    assert.equal(fs.readFileSync(r.preserved, 'utf8'), '{"kind":"mute-set","id":"3","seq":2,"pr');
    assert.deepEqual(verifyChain(dir), { ok: true, entries: 3 });
    const last = fs.readFileSync(file, 'utf8').trim().split('\n').pop();
    assert.equal(JSON.parse(last).kind, 'chain-recovered');
    assert.equal(JSON.parse(last).discardedBytes, Buffer.byteLength('{"kind":"mute-set","id":"3","seq":2,"pr'));
  });
  it('a tampered middle line is NOT recoverable (control: intact chain recovers nothing)', () => {
    const dir = seed();
    assert.deepEqual(recoverTornTail(dir), { ok: true, recovered: false });
    const file = path.join(dir, CHAIN_FILE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"id":"1"', '"id":"9"'));
    const r = recoverTornTail(dir);
    assert.equal(r.ok, false);
    assert.match(r.reason, /refusing to repair/);
  });
  it('the CLI --recover repairs and then verifies', () => {
    const dir = seed();
    fs.appendFileSync(path.join(dir, CHAIN_FILE), '{"ki');
    const root = path.dirname(path.dirname(dir));
    const out = [];
    const code = main(['--project', root, '--recover'], { log: (m) => out.push(m), error: (m) => out.push(m) });
    assert.equal(code, 0);
    assert.match(out.join('\n'), /recovered: cut 4 bytes/);
    assert.match(out.join('\n'), /chain: VERIFIED \(3 entries\)/);
  });
});
