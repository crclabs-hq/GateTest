'use strict';
/**
 * GT-S.7 `secrets:history`: a credential committed and later deleted is still
 * readable by anyone who clones, and the working-tree scan cannot see it.
 *
 * Control pair (Doctrine 3): a live-shaped key added then deleted FIRES with
 * the commit sha; a placeholder added then deleted stays QUIET; a key still in
 * HEAD is reported once, by the tree rule, never again by the history rule.
 * Three-state answers (Doctrine 1, 6): a shallow clone, a directory with no
 * .git and hosted mode are NOT CHECKED, a tiny budget is PARTIAL, a full read
 * with no hit is a pass.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');
const SecretsModule = require('../src/modules/secrets');
const { notCheckedVerdict } = require('../src/core/not-checked');

// Assembled at run time so this file holds no key-shaped literal of its own.
const LIVE = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');
const PLACEHOLDER = ['ghp', '_', 'x'.repeat(36)].join('');

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A repo whose history is the given commits: [{ file, content }] where content null deletes the file. */
function repoWith(commits) {
  const dir = makeTempDir('gt-sechist-');
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\n.env.*\n*.pem\n*.key\ncredentials.json\nnode_modules\n');
  for (const [i, c] of commits.entries()) {
    const abs = path.join(dir, c.file);
    if (c.content === null) fs.rmSync(abs); else fs.writeFileSync(abs, c.content);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', `c${i + 1}`);
  }
  return dir;
}

const makeResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });
async function scan(dir, config = {}) {
  const result = makeResult();
  await new SecretsModule().run(result, { projectRoot: dir, ...config });
  return result;
}
const histFindings = (r) => r.checks.filter((c) => c.name.startsWith('secrets:history:') && c.passed === false);
const histNote = (r) => r.checks.find((c) => c.name === 'secrets:history');
const keyLine = (v) => `const token = '${v}';\n`;

describe('secrets:history control pair', () => {
  it('POSITIVE: a key added in commit 1 and deleted in commit 2 fires, naming the commit, path and line, never the value', async () => {
    const dir = repoWith([
      { file: 'config.js', content: `// cfg\n${keyLine(LIVE)}module.exports = {};\n` },
      { file: 'config.js', content: '// cfg\nmodule.exports = {};\n' },
    ]);
    const sha = git(dir, 'rev-parse', 'HEAD~1'); // the last commit that held the key
    const r = await scan(dir);
    const hits = histFindings(r);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'warning');
    assert.equal(hits[0].file, 'config.js');
    assert.equal(hits[0].line, 2);
    assert.match(hits[0].name, new RegExp(`^secrets:history:${sha.slice(0, 8)}:config\\.js$`));
    assert.match(hits[0].message, /rotate/i);
    assert.match(hits[0].message, new RegExp(sha.slice(0, 8)));
    assert.ok(!JSON.stringify(r.checks).includes(LIVE), 'the secret value must never be printed');
    assert.equal(r.checks.filter((c) => c.passed === false && !c.name.startsWith('secrets:history:')).length, 0, 'the key is gone from HEAD, so only the history rule speaks');
  });

  it('NEGATIVE: a placeholder key added then deleted stays quiet', async () => {
    const dir = repoWith([
      { file: 'config.js', content: keyLine(PLACEHOLDER) },
      { file: 'config.js', content: 'module.exports = {};\n' },
    ]);
    const r = await scan(dir);
    assert.equal(histFindings(r).length, 0);
    assert.match(histNote(r).message, /2 of 2 commits read/);
  });

  it('NEGATIVE: a key still in HEAD is reported once, by the tree rule, not again by history', async () => {
    const dir = repoWith([
      { file: 'config.js', content: keyLine(LIVE) },
      { file: 'config.js', content: `// reformatted\n${keyLine(LIVE)}` },
      { file: 'other.js', content: 'module.exports = 1;\n' },
    ]);
    const r = await scan(dir);
    assert.equal(histFindings(r).length, 0);
    const tree = r.checks.filter((c) => c.passed === false && c.name === 'secrets:config.js');
    assert.equal(tree.length, 1);
  });

  it('a clean full read passes, and says how much it read', async () => {
    const dir = repoWith([{ file: 'a.js', content: 'module.exports = 1;\n' }, { file: 'a.js', content: 'module.exports = 2;\n' }]);
    const r = await scan(dir);
    assert.equal(r.checks.filter((c) => c.passed === false).length, 0);
    assert.equal(histNote(r).passed, true);
    assert.notEqual(histNote(r).notChecked, true);
    assert.equal(notCheckedVerdict(r.checks), null);
  });
});

describe('secrets:history is never a silent pass', () => {
  it('a shallow clone is NOT CHECKED, with the reason', async () => {
    const origin = repoWith([
      { file: 'config.js', content: keyLine(LIVE) },
      { file: 'config.js', content: 'module.exports = {};\n' },
      { file: 'z.js', content: 'module.exports = 3;\n' },
    ]);
    const parent = makeTempDir('gt-sechist-clone-');
    const clone = path.join(parent, 'c');
    execFileSync('git', ['clone', '-q', '--depth', '1', `file://${origin}`, clone], { stdio: 'ignore' });
    const r = await scan(clone);
    assert.equal(histFindings(r).length, 0);
    const note = histNote(r);
    assert.equal(note.notChecked, true);
    assert.match(note.message, /NOT checked: .*shallow clone/);
    assert.equal(notCheckedVerdict(r.checks), null, 'the tree scan did run, so the module is not filed skipped');
  });

  it('a directory with no .git is NOT CHECKED', async () => {
    const dir = makeTempDir('gt-sechist-nogit-');
    fs.writeFileSync(path.join(dir, 'a.js'), 'module.exports = 1;\n');
    const note = histNote(await scan(dir));
    assert.equal(note.notChecked, true);
    assert.match(note.message, /no \.git directory/);
  });

  it('hosted mode is NOT CHECKED even when a .git is present', async () => {
    const dir = repoWith([{ file: 'config.js', content: keyLine(LIVE) }, { file: 'config.js', content: 'x\n' }]);
    const r = await scan(dir, { _runnerOptions: { hosted: true } });
    assert.equal(histFindings(r).length, 0);
    assert.match(histNote(r).message, /NOT checked: hosted scans/);
  });

  it('a tiny byte budget is PARTIAL: read commits are judged, the rest is said', async () => {
    const commits = [];
    for (let i = 0; i < 6; i++) commits.push({ file: `f${i}.js`, content: `module.exports = ${i};\n${'// pad\n'.repeat(400)}` });
    const dir = repoWith(commits);
    const r = await scan(dir, { modules: { secrets: { history: { maxBytes: 3000 } } } });
    const note = histNote(r);
    assert.equal(note.notChecked, true);
    assert.match(note.message, /PARTIAL.*\d+ of \d+ commits read/);
  });

  it('the commit bound is said when older history exists', async () => {
    const dir = repoWith([{ file: 'a.js', content: '1\n' }, { file: 'a.js', content: '2\n' }, { file: 'a.js', content: '3\n' }]);
    const r = await scan(dir, { modules: { secrets: { history: { maxCommits: 2 } } } });
    assert.match(histNote(r).message, /2 of 3 commits read.*older history not read/);
  });

  it('the quick suite does not run it; history:false switches it off; an explicit setting switches it on in quick', async () => {
    const dir = repoWith([{ file: 'config.js', content: keyLine(LIVE) }, { file: 'config.js', content: 'x\n' }]);
    assert.equal(histNote(await scan(dir, { _runnerOptions: { suite: 'quick' } })), undefined);
    assert.equal(histNote(await scan(dir, { modules: { secrets: { history: false } } })), undefined);
    const on = await scan(dir, { _runnerOptions: { suite: 'quick' }, modules: { secrets: { history: true } } });
    assert.equal(histFindings(on).length, 1);
  });
});
