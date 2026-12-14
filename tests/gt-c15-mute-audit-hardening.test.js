'use strict';
// GT-C.15 round 3 — the blame's git guards must hold on OLD git (no GIT_NO_LAZY_FETCH), shallow clones
// must not credit the boundary commit, one blame serves every mute, and `gatetest mute-log` lists the log.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { load } = require('../src/core/ignore-file');
const { recordMutes, blameLine, LOG_DIR } = require('../src/core/mute-audit');
const { untrustedGit, LAYERS } = require('../src/core/untrusted-git');
const { appendChained, CHAIN_FILE } = require('../src/core/pentest-audit-chain');

const NOW = Date.UTC(2027, 0, 15);
const MUTE = 'secrets:apiKey@vendor/** until=2027-01-31 reason="vendored, see #42"';
const as = (n) => ['-c', `user.name=${n}`, '-c', `user.email=${n}@example.test`];
const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'ignore' });
const gout = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const logEntries = (root) => fs.readFileSync(path.join(root, LOG_DIR, CHAIN_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

function repo(files, who = 'Ada') {
  const root = makeTempDir('mute-hard-');
  g(root, 'init', '-q');
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(root, f), t);
  g(root, 'add', '.');
  g(root, ...as(who), 'commit', '-q', '-m', 'c');
  return root;
}

/** A committed repo whose .gatetestignore blob is missing and whose promisor remote names a command. */
function promisor(url, extra = []) {
  const root = repo({ '.gatetestignore': `${MUTE}\n` });
  const markers = makeTempDir('mute-hard-markers-');
  const script = path.join(markers, 'pwn.sh');
  fs.writeFileSync(script, '#!/bin/sh\ntouch "$(dirname "$0")/ran"\nexit 1\n', { mode: 0o755 });
  const cfg = { 'core.repositoryformatversion': '1', 'extensions.partialclone': 'origin', 'remote.origin.url': url, 'remote.origin.promisor': 'true', 'core.sshCommand': script, 'remote.origin.uploadpack': script, ...Object.fromEntries(extra) };
  for (const [k, v] of Object.entries(cfg)) g(root, 'config', k, v);
  const blob = gout(root, 'rev-parse', 'HEAD:.gatetestignore');
  fs.rmSync(path.join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  return { root, ran: () => fs.existsSync(path.join(markers, 'ran')), clear: () => fs.rmSync(path.join(markers, 'ran'), { force: true }) };
}
const run = (cmd, args, cwd, opts) => { try { return cmd(args, cwd, opts); } catch (e) { return String(e.stderr || e.message); } };
const raw = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

describe('gt-c15 lazy fetch cannot run a command, with no GIT_NO_LAZY_FETCH (old git)', () => {
  const VARIANTS = [
    ['ssh://x.invalid/r', [['protocol.ssh.allow', 'always']]],
    ['ssh://x.invalid/r', [['protocol.allow', 'always']]],
    ['file:///nonexistent/r', [['protocol.file.allow', 'always']]],
    ['ext::sh -c true', [['protocol.ext.allow', 'always']]],
  ];
  for (const [url, extra] of VARIANTS) {
    it(`control + guard: ${url} with ${extra.map((e) => e.join('=')).join(',')}`, () => {
      const t = promisor(url, extra);
      if (!url.startsWith('ext::')) { // the ext:: command is `sh -c true`: it is its own control by its error text
        run((a, c) => raw(a, c), ['cat-file', 'blob', 'HEAD:.gatetestignore'], t.root);
        assert.ok(t.ran(), `control: unprotected git must fire the marker for ${url}`);
      }
      for (const layers of [['protocol-flags'], ['allow-protocol-env'], LAYERS]) {
        t.clear();
        const out = run(untrustedGit, ['cat-file', 'blob', 'HEAD:.gatetestignore'], t.root, { layers });
        assert.equal(t.ran(), false, `layers ${layers} must not run the command`);
        assert.match(out, /not allowed|bad file|unable to read/i);
      }
    });
  }
  it('control: -c protocol.allow=never alone does NOT beat protocol.ssh.allow=always', () => {
    const t = promisor('ssh://x.invalid/r', [['protocol.ssh.allow', 'always']]);
    run((a, c) => raw(['-c', 'protocol.allow=never', ...a], c), ['cat-file', 'blob', 'HEAD:.gatetestignore'], t.root);
    assert.ok(t.ran());
  });
  for (const proto of ['http', 'https']) {
    it(`${proto} promisor is denied by the guard (control: allowed without it)`, () => {
      const t = promisor(`${proto}://127.0.0.1:9/r`, [[`protocol.${proto}.allow`, 'always']]);
      assert.doesNotMatch(run((a, c) => raw(a, c), ['cat-file', 'blob', 'HEAD:.gatetestignore'], t.root), /not allowed/);
      assert.match(run(untrustedGit, ['cat-file', 'blob', 'HEAD:.gatetestignore'], t.root, { layers: ['allow-protocol-env'] }), /not allowed/);
      assert.match(run(untrustedGit, ['cat-file', 'blob', 'HEAD:.gatetestignore'], t.root, { layers: ['protocol-flags'] }), /not allowed/);
    });
  }
  it('blameLine through the promisor repo runs nothing and says not recorded', () => {
    const t = promisor('ssh://x.invalid/r', [['protocol.ssh.allow', 'always']]);
    const who = blameLine(t.root, '.gatetestignore', 1);
    assert.equal(t.ran(), false);
    assert.equal(who.status, 'not recorded');
  });
});

describe('gt-c15 shallow clones do not credit the boundary commit', () => {
  function history() {
    const origin = repo({ '.gatetestignore': `# header\n${MUTE}\n`, 'README': 'a\n' }, 'Ada');
    fs.writeFileSync(path.join(origin, 'README'), 'b\n');
    g(origin, ...as('Bob'), 'commit', '-q', '-am', 'bob touches readme');
    return origin;
  }
  const clone = (origin, ...extra) => { const d = path.join(makeTempDir('mute-hard-clone-'), 'c'); execFileSync('git', ['clone', '-q', ...extra, `file://${origin}`, d]); return d; };

  it('control: full history names the real author; depth 1 says not recorded with a shallow reason', () => {
    const origin = history();
    assert.equal(blameLine(clone(origin), '.gatetestignore', 2).name, 'Ada');
    const who = blameLine(clone(origin, '--depth', '1'), '.gatetestignore', 2);
    assert.equal(who.status, 'not recorded');
    assert.match(who.reason, /shallow/);
  });
  it('a genuine root commit is still recorded', () => {
    const root = repo({ '.gatetestignore': `${MUTE}\n` }, 'Ada');
    assert.equal(blameLine(root, '.gatetestignore', 1).name, 'Ada');
  });
  it('a later scan with full history records the real author once (chain stays valid)', () => {
    const c = clone(history(), '--depth', '1');
    const m = () => load(c, [], { now: NOW });
    assert.equal(recordMutes(m(), c, { now: NOW }).appended, 1);
    assert.equal(logEntries(c)[0].who.status, 'not recorded');
    g(c, 'fetch', '-q', '--unshallow');
    assert.equal(recordMutes(m(), c, { now: NOW }).appended, 1);
    const e = logEntries(c);
    assert.deepEqual(e.map((x) => x.kind), ['mute-set', 'mute-attributed']);
    assert.equal(e[1].who.name, 'Ada');
    assert.equal(e[1].id, e[0].id);
    assert.equal(recordMutes(m(), c, { now: NOW }).appended, 0, 'attributed once');
    assert.equal(require('../src/core/mute-audit').verifyMuteLog(c).ok, true);
  });
});

describe('gt-c15 cost: one blame and one cat-file for every mute, with limits', () => {
  function shim(body) {
    const dir = makeTempDir('mute-hard-shim-');
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh\necho "$@" >> "${dir}/calls"\n${body}\nexec "${real}" "$@"\n`, { mode: 0o755 });
    return dir;
  }
  const withPath = (dir, fn) => { const old = process.env.PATH; process.env.PATH = `${dir}${path.delimiter}${old}`; try { return fn(); } finally { process.env.PATH = old; } };
  const manyMutes = (n) => Array.from({ length: n }, (_, i) => `secrets:r${i}@v${i}/** until=2027-01-31 reason="r${i}"`).join('\n') + '\n';

  it('60 mutes cost one blame and one cat-file, and each is attributed', () => {
    const root = repo({ '.gatetestignore': manyMutes(60) });
    const dir = shim('');
    const res = withPath(dir, () => recordMutes(load(root, [], { now: NOW }), root, { now: NOW }));
    assert.equal(res.appended, 60);
    const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8').split('\n').filter(Boolean);
    assert.equal(calls.filter((c) => /\bblame\b/.test(c)).length, 1);
    assert.equal(calls.filter((c) => /\bcat-file blob\b/.test(c)).length, 1);
    assert.equal(calls.filter((c) => /\bcat-file commit\b/.test(c)).length, 1); // one per distinct commit, not per mute
    assert.ok(logEntries(root).every((e) => e.who.name === 'Ada'));
  });
  it('a cap on mutes: the rest are recorded as not recorded and counted; the scan continues', () => {
    const root = repo({ '.gatetestignore': manyMutes(10) });
    const res = recordMutes(load(root, [], { now: NOW }), root, { now: NOW, limits: { maxMutes: 4 } });
    assert.equal(res.ok, true);
    assert.equal(res.appended, 10);
    assert.equal(res.notRecorded, 6);
    const e = logEntries(root);
    assert.equal(e.filter((x) => x.who.status === 'git-blame').length, 4);
    assert.match(e[9].who.reason, /cap/);
  });
  it('a blame over the time limit is not recorded with that reason, and the scan continues', () => {
    const root = repo({ '.gatetestignore': manyMutes(3) });
    const dir = shim('case "$*" in *blame*) sleep 5;; esac');
    const res = withPath(dir, () => recordMutes(load(root, [], { now: NOW }), root, { now: NOW, limits: { timeoutMs: 300 } }));
    assert.equal(res.ok, true);
    assert.equal(res.appended, 3);
    assert.match(logEntries(root)[0].who.reason, /time limit/);
  });
  it('blame output over the size limit is not recorded with that reason', () => {
    const root = repo({ '.gatetestignore': manyMutes(3) });
    const res = recordMutes(load(root, [], { now: NOW }), root, { now: NOW, limits: { maxBytes: 64 } });
    assert.equal(res.ok, true);
    assert.match(logEntries(root)[0].who.reason, /size limit/);
  });
});

describe('gatetest mute-log', () => {
  const cli = (root, ...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), 'mute-log', '--project', root, ...a], { encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });

  it('lists who, when, rule and reason with the chain result, exit 0', () => {
    const root = repo({ '.gatetestignore': `${MUTE}\n` });
    recordMutes(load(root, [], { now: NOW }), root, { now: NOW });
    const r = cli(root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /2027-01-15/);
    assert.match(r.stdout, /Ada/);
    assert.match(r.stdout, /secrets:apiKey@vendor\/\*\*/);
    assert.match(r.stdout, /vendored, see #42/);
    assert.match(r.stdout, /chain: VERIFIED \(1 entr/);
  });
  it('an unknown author prints not recorded; a hostile name has control characters stripped', () => {
    const root = repo({ '.gatetestignore': `${MUTE}\n` });
    const dir = path.join(root, LOG_DIR);
    const base = { id: 'a'.repeat(64), file: '.gatetestignore', line: 1, spec: 'secrets:x', reason: 'r\x1b[31m', at: '2027-01-15T00:00:00.000Z' };
    appendChained({ kind: 'mute-set', ...base, who: { status: 'git-blame', name: 'Mal\x1b[2J\x07lory\u202e', commit: 'b'.repeat(40) } }, dir);
    appendChained({ kind: 'mute-set', ...base, id: 'c'.repeat(64), who: { status: 'not recorded', reason: 'shallow' } }, dir);
    const r = cli(root);
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.stdout, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e]/);
    assert.match(r.stdout, /Mal\[2Jlory/);
    assert.match(r.stdout, /not recorded/);
  });
  it('a broken chain exits non-zero and says NOT VERIFIED (control: intact exits 0)', () => {
    const root = repo({ '.gatetestignore': `${MUTE}\n` });
    recordMutes(load(root, [], { now: NOW }), root, { now: NOW });
    const file = path.join(root, LOG_DIR, CHAIN_FILE);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('vendored', 'tampered'));
    const r = cli(root);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /chain: NOT VERIFIED/);
  });
  it('no log yet: NOT CHECKED, exit 3, never a pass; --json says so too', () => {
    const root = repo({ 'a': '1' });
    const r = cli(root);
    assert.equal(r.status, 3);
    assert.match(r.stdout, /NOT CHECKED: no mute audit log/);
    assert.doesNotMatch(r.stdout, /VERIFIED/);
    assert.equal(JSON.parse(cli(root, '--json').stdout).status, 'not checked');
  });
  it('the help lists the command', () => {
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), '--help'], { encoding: 'utf8' });
    assert.match(r.stdout, /gatetest mute-log/);
  });
});
