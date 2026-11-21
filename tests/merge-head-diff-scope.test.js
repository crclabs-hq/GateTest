'use strict';
// A PR head that merges the target branch into the PR branch keeps its diff scope.
// Measured defect (2026-11-21): Merjax PR 9810 head abf0d11b49 ran 67 of 83 modules with 5,600+ issues,
// because the push's base (the branch's previous tip) .. head held all of the target branch's new work,
// went over the diff-scope limit, and planDiffScope fell back to the whole tree.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { planDiffScope, baseForMergeHead } = require('../src/core/diff-scope');

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const commitAll = (dir, msg) => { git(dir, 'add', '-A'); git(dir, ...ID, 'commit', '-qm', msg); return git(dir, 'rev-parse', 'HEAD'); };
const write = (dir, rel, body) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
const changedBetween = (dir, a, b) => git(dir, 'diff', '--name-only', a, b).split('\n').filter(Boolean);

// A real repository: 400 files on main, a PR branch changing 2, main then moves 200 files, main merged in.
function mergeOfMainRepo() {
  const dir = makeTempDir('gt-merge-scope-');
  git(dir, 'init', '-q', '-b', 'main');
  for (let i = 0; i < 400; i++) write(dir, `src/f${i}.js`, `module.exports = ${i};\n`);
  commitAll(dir, 'base');
  git(dir, 'checkout', '-qb', 'pr');
  write(dir, 'src/f1.js', 'module.exports = "pr";\n'); commitAll(dir, 'pr change 1');
  write(dir, 'src/new-pr.js', 'module.exports = 1;\n');
  const prevTip = commitAll(dir, 'pr change 2');
  git(dir, 'checkout', '-q', 'main');
  for (let i = 100; i < 300; i++) write(dir, `src/f${i}.js`, `module.exports = "main${i}";\n`);
  const mainTip = commitAll(dir, 'main moves');
  git(dir, 'checkout', '-q', 'pr');
  git(dir, ...ID, 'merge', '-q', '--no-ff', '-m', 'Merge main into pr', 'main');
  const head = git(dir, 'rev-parse', 'HEAD');
  const parents = git(dir, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1);
  return { dir, prevTip, mainTip, head, parents };
}
const plan = (base, changed, extra = {}) => planDiffScope({ eligible: true, base, changed, filesInRepo: 401, env: {}, ...extra });

describe('a head that merges the target branch into the PR branch', () => {
  const r = mergeOfMainRepo();
  it('reproduces: previous tip .. head is over the limit and the plan falls back to the whole tree', () => {
    const wrong = changedBetween(r.dir, r.prevTip, r.head);
    assert.ok(wrong.length >= 200, `previous tip .. merge head changes ${wrong.length} files`);
    const p = plan(r.prevTip, wrong);
    assert.strictEqual(p.scope, 'full');
    assert.match(p.reason, /over the diff-scope limit/);
  });
  it('(b) the merged-in parent as base gives the PR\'s own changed files and stays diff-scoped', () => {
    assert.deepStrictEqual(r.parents, [r.prevTip, r.mainTip]);
    const fixed = baseForMergeHead({ base: r.prevTip, parents: r.parents });
    assert.strictEqual(fixed.base, r.mainTip);
    assert.strictEqual(fixed.replaced, r.prevTip);
    const changed = changedBetween(r.dir, fixed.base, r.head).sort();
    assert.deepStrictEqual(changed, ['src/f1.js', 'src/new-pr.js']);
    const p = plan(fixed.base, changed);
    assert.strictEqual(p.scope, 'diff');
    assert.deepStrictEqual([...p.changed].sort(), changed);
  });
  it('(a) an ordinary one-parent head, or a base that is not a parent, keeps its base', () => {
    assert.strictEqual(baseForMergeHead({ base: r.prevTip, parents: [r.prevTip] }).base, r.prevTip);
    assert.strictEqual(baseForMergeHead({ base: r.mainTip, parents: [r.prevTip, 'a'.repeat(40)] }).base, r.mainTip);
    assert.strictEqual(baseForMergeHead({ base: r.prevTip, parents: [] }).base, r.prevTip);
    assert.strictEqual(baseForMergeHead({ base: null, parents: r.parents }).base, null);
  });
  it('(b) the merged-in side is chosen whichever order the host lists the parents', () => {
    assert.strictEqual(baseForMergeHead({ base: r.prevTip, parents: [r.mainTip, r.prevTip] }).base, r.mainTip);
  });
  it('(c) parents unreadable: an over-limit change falls back AND says the merge could not be ruled out', () => {
    const wrong = changedBetween(r.dir, r.prevTip, r.head);
    const p = plan(r.prevTip, wrong, { parentsUnknown: true });
    assert.strictEqual(p.scope, 'full');
    assert.match(p.reason, /parents could not be read/);
    assert.doesNotMatch(plan(r.prevTip, wrong).reason, /parents could not be read/);
  });
});

describe('the scan executor asks for the head parents before it diffs', () => {
  const src = fs.readFileSync(path.join(__dirname, '../website/app/lib/scan-executor.ts'), 'utf8');
  it('reads the parents, rebases through the one definition, and passes parentsUnknown to the plan', () => {
    assert.match(src, /fetchCommitParents\(owner, repo, ref, token, host\)/);
    assert.match(src, /baseRef = baseForMergeHead\(\{ base: baseRef, parents: read\.parents \}\)\.base/);
    assert.match(src, /parentsUnknown,\n/);
  });
});
