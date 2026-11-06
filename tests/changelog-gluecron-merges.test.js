// The public changelog must read Gluecron-era merges (since 2026-10-12) and
// keep internal PRs (docs, handoff, ADR stages) off the public page.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { describeCommit, isChangelogWorthy } = require('../scripts/generate-changelog.js');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'generate-changelog.js');

describe('changelog — Gluecron merge subject', () => {
  it('control: GitHub shape still reads the title from the body', () => {
    assert.deepEqual(describeCommit('Merge pull request #7 from o/b', '\nA title\n'), { pr: 7, title: 'A title' });
  });
  it('Gluecron shape reads PR number and title from the subject', () => {
    assert.deepEqual(describeCommit('Merge pull request #8105: [handoff] 2026-11-06 note', ''),
      { pr: 8105, title: '[handoff] 2026-11-06 note' });
  });
  it('internal tags are excluded even when they touch engine files; product tags stay', () => {
    const e = (title, areas) => ({ title, areas });
    assert.equal(isChangelogWorthy(e('[ADR-005 stage 0] Pen-test safety gate', { engine: 33 })), false);
    assert.equal(isChangelogWorthy(e('[docs] Session close', { engine: 3, docs: 2 })), false);
    assert.equal(isChangelogWorthy(e('[docs] only notes', { docs: 2 })), false);
    assert.equal(isChangelogWorthy(e('[fix] dead-code follows re-exports', { engine: 2, tests: 1 })), true);
    assert.equal(isChangelogWorthy(e('[GT-F.3] scan_url honesty', { engine: 1 })), true);
  });
});

describe('changelog — fixture history with both merge shapes', () => {
  let dir, data;
  before(() => {
    dir = makeTempDir('gt-chl-');
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'ignore' });
    const put = (f, c) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); };
    g('init', '-q', '-b', 'main');
    put('package.json', '{"version":"1.0.0"}');
    g('add', '.'); g('commit', '-q', '-m', 'init');
    const pr = (branch, file, msg, body) => {
      g('checkout', '-q', '-b', branch); put(file, branch); g('add', '.'); g('commit', '-q', '-m', 'work');
      g('checkout', '-q', 'main'); g('merge', '--no-ff', '-q', branch, '-m', msg, ...(body ? ['-m', body] : []));
    };
    pr('a', 'src/a.js', 'Merge pull request #1 from o/a', 'GitHub shape title');
    pr('b', 'src/b.js', 'Merge pull request #2: [fix] Gluecron shape title');
    pr('c', 'docs/c.md', 'Merge pull request #3: [docs] internal note');
    const out = path.join(dir, 'out.json');
    execFileSync('node', [SCRIPT, '--repo', dir, '--out', out, '--ref', 'main'], { stdio: 'ignore' });
    data = JSON.parse(fs.readFileSync(out, 'utf8'));
  });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('both shapes parse with the right pr and title; no merge is left unparsed', () => {
    const by = Object.fromEntries(data.entries.filter((e) => e.pr).map((e) => [e.pr, e.title]));
    assert.equal(by[1], 'GitHub shape title');
    assert.equal(by[2], '[fix] Gluecron shape title');
  });
  it('the docs-only internal PR is excluded', () => {
    assert.equal(data.entries.some((e) => e.pr === 3), false);
  });
});
