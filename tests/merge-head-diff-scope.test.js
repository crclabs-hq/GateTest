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
const { planDiffScope, baseForMergeHead, mergedInParent, BASE_SOURCES } = require('../src/core/diff-scope');
const { extractGitHubEvent } = require('../website/app/lib/github-events.js');
const { validatePushPayload } = require('../website/app/lib/events-push.js');

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
const commitAll = (dir, msg) => { git(dir, 'add', '-A'); git(dir, ...ID, 'commit', '-qm', msg); return git(dir, 'rev-parse', 'HEAD'); };
const write = (dir, rel, body) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
// The host's ancestry proof, answered by git here: is `sha` the tip of `branch` or an ancestor of it?
const onBranch = (dir, sha, branch) => { try { execFileSync('git', ['merge-base', '--is-ancestor', sha, branch], { cwd: dir }); return true; } catch { return false; } };
// What scan-executor.ts does with the head's parents, composed from the same two definitions.
function decide(dir, { base, baseSource, parents, target = 'main' }) {
  const other = mergedInParent({ base, baseSource, parents });
  const proof = other ? onBranch(dir, other, target) : null;
  return baseForMergeHead({ base, baseSource, parents, otherParentOnTarget: proof === true });
}
const parentsOf = (dir, head) => git(dir, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1);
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
const PB = BASE_SOURCES.PUSH_BEFORE;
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
    const fixed = decide(r.dir, { base: r.prevTip, baseSource: PB, parents: r.parents });
    assert.strictEqual(fixed.base, r.mainTip);
    assert.strictEqual(fixed.replaced, r.prevTip);
    const changed = changedBetween(r.dir, fixed.base, r.head).sort();
    assert.deepStrictEqual(changed, ['src/f1.js', 'src/new-pr.js']);
    const p = plan(fixed.base, changed);
    assert.strictEqual(p.scope, 'diff');
    assert.deepStrictEqual([...p.changed].sort(), changed);
  });
  it('(a) an ordinary one-parent head, or a base that is not a parent, keeps its base', () => {
    const ok = { baseSource: PB, otherParentOnTarget: true };
    assert.strictEqual(baseForMergeHead({ base: r.prevTip, parents: [r.prevTip], ...ok }).base, r.prevTip);
    assert.strictEqual(baseForMergeHead({ base: r.mainTip, parents: [r.prevTip, 'a'.repeat(40)], ...ok }).base, r.mainTip);
    assert.strictEqual(baseForMergeHead({ base: r.prevTip, parents: [], ...ok }).base, r.prevTip);
    assert.strictEqual(baseForMergeHead({ base: null, parents: r.parents, ...ok }).base, null);
  });
  it('(b) the merged-in side is chosen whichever order the host lists the parents', () => {
    assert.strictEqual(decide(r.dir, { base: r.prevTip, baseSource: PB, parents: [r.mainTip, r.prevTip] }).base, r.mainTip);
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
    assert.match(src, /baseForMergeHead\(\{ base: baseRef, baseSource: rb\.baseSource, parents: read\.parents, otherParentOnTarget: /);
    assert.match(src, /rb\?\.baseSource === BASE_SOURCES\.PUSH_BEFORE/);
    assert.match(src, /fetchCommitOnBranch\(owner, repo, other, target, token, host\)/);
    assert.match(src, /parentsUnknown,\n/);
  });
});

describe('narrowing is proven: the base is the previous tip and the merged-in parent is on the target', () => {
  // The PR branches from main@A with c1; main advances to B; the dev merges main in: M = merge(c1, B).
  function syncRepo() {
    const dir = makeTempDir('gt-merge-sync-');
    git(dir, 'init', '-q', '-b', 'main');
    for (let i = 0; i < 40; i++) write(dir, `src/f${i}.js`, `module.exports = ${i};\n`);
    commitAll(dir, 'A');
    git(dir, 'checkout', '-qb', 'pr');
    write(dir, 'src/pr-only.js', 'module.exports = "c1";\n');
    const c1 = commitAll(dir, 'c1');
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'src/main-new.js', 'module.exports = "B";\n');
    const B = commitAll(dir, 'B');
    git(dir, 'checkout', '-q', 'pr');
    git(dir, ...ID, 'merge', '-q', '--no-ff', '-m', 'Merge main into pr', 'main');
    const M = git(dir, 'rev-parse', 'HEAD');
    return { dir, c1, B, M, parents: parentsOf(dir, M) };
  }

  it('a PR base sha or a merge-base (both are main tip B) is never swapped: the PR\'s own file stays in scope', () => {
    const r = syncRepo();
    assert.deepStrictEqual(r.parents, [r.c1, r.B]);
    for (const baseSource of [BASE_SOURCES.PR_BASE, BASE_SOURCES.MERGE_BASE, BASE_SOURCES.UNKNOWN, undefined]) {
      const out = decide(r.dir, { base: r.B, baseSource, parents: r.parents });
      assert.strictEqual(out.base, r.B, `base source ${baseSource} must keep the base`);
      assert.ok(changedBetween(r.dir, out.base, r.M).includes('src/pr-only.js'), 'the PR\'s c1 file is in scope');
      assert.ok(!changedBetween(r.dir, out.base, r.M).includes('src/main-new.js'));
    }
    // even a caller that claims the proof does not rebase a base that is not the previous tip
    assert.strictEqual(baseForMergeHead({ base: r.B, baseSource: BASE_SOURCES.PR_BASE, parents: r.parents, otherParentOnTarget: true }).base, r.B);
  });

  it('a topic branch merged into the PR (the other parent is not on main) keeps the base', () => {
    const r = syncRepo();
    git(r.dir, 'checkout', '-qb', 'topic', r.c1);
    write(r.dir, 'src/topic.js', 'module.exports = "unreviewed";\n');
    const T = commitAll(r.dir, 'topic work');
    git(r.dir, 'checkout', '-q', 'pr');
    git(r.dir, ...ID, 'merge', '-q', '--no-ff', '-m', 'Merge topic', 'topic');
    const M2 = git(r.dir, 'rev-parse', 'HEAD');
    const parents = parentsOf(r.dir, M2);
    assert.deepStrictEqual(parents, [r.M, T]);
    assert.strictEqual(onBranch(r.dir, T, 'main'), false);
    const out = decide(r.dir, { base: r.M, baseSource: PB, parents });
    assert.strictEqual(out.base, r.M);
    assert.ok(changedBetween(r.dir, out.base, M2).includes('src/topic.js'), 'the topic branch\'s change is read');
  });

  it('the original case (push base = previous tip, other parent = main tip) narrows to the PR\'s files plus the conflict edits', () => {
    const dir = makeTempDir('gt-merge-conflict-');
    git(dir, 'init', '-q', '-b', 'main');
    write(dir, 'src/conflict.js', 'line 1\nline 2\nline 3\n');
    for (let i = 0; i < 30; i++) write(dir, `src/f${i}.js`, `module.exports = ${i};\n`);
    commitAll(dir, 'A');
    git(dir, 'checkout', '-qb', 'pr');
    write(dir, 'src/conflict.js', 'line 1\nPR 2\nline 3\n'); write(dir, 'src/pr-new.js', 'x\n');
    const prevTip = commitAll(dir, 'pr');
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'src/conflict.js', 'line 1\nMAIN 2\nline 3\n'); write(dir, 'src/main-only.js', 'y\n');
    const mainTip = commitAll(dir, 'main');
    git(dir, 'checkout', '-q', 'pr');
    try { git(dir, ...ID, 'merge', '-q', '--no-ff', '-m', 'Merge main', 'main'); } catch { /* conflict, resolved next */ }
    write(dir, 'src/conflict.js', 'line 1\nPR+MAIN 2\nline 3\n');
    git(dir, 'add', '-A'); git(dir, ...ID, 'commit', '-qm', 'Merge main into pr');
    const head = git(dir, 'rev-parse', 'HEAD');
    const parents = parentsOf(dir, head);
    const out = decide(dir, { base: prevTip, baseSource: PB, parents });
    assert.strictEqual(out.base, mainTip);
    assert.deepStrictEqual(changedBetween(dir, out.base, head).sort(), ['src/conflict.js', 'src/pr-new.js']);
  });

  it('the merged-in parent may be an ancestor of the target tip, not only its tip', () => {
    const r = mergeOfMainRepo();
    git(r.dir, 'checkout', '-q', 'main');
    write(r.dir, 'src/later.js', 'z\n'); commitAll(r.dir, 'main moves on after the merge point');
    assert.notStrictEqual(git(r.dir, 'rev-parse', 'main'), r.mainTip);
    assert.strictEqual(decide(r.dir, { base: r.prevTip, baseSource: PB, parents: r.parents }).base, r.mainTip);
  });

  it('anything unknown keeps the base: no proof, a failed proof, an unknown source, three parents, a missing base', () => {
    const r = mergeOfMainRepo();
    const p = { base: r.prevTip, baseSource: PB, parents: r.parents };
    for (const otherParentOnTarget of [undefined, null, false, 'yes', 1]) {
      assert.strictEqual(baseForMergeHead({ ...p, otherParentOnTarget }).base, r.prevTip, `proof ${String(otherParentOnTarget)}`);
    }
    assert.strictEqual(baseForMergeHead({ ...p, baseSource: undefined, otherParentOnTarget: true }).base, r.prevTip);
    assert.strictEqual(baseForMergeHead({ ...p, parents: [...r.parents, 'c'.repeat(40)], otherParentOnTarget: true }).base, r.prevTip);
    assert.strictEqual(baseForMergeHead({ ...p, parents: [r.prevTip, r.prevTip], otherParentOnTarget: true }).base, r.prevTip);
    assert.strictEqual(baseForMergeHead({ ...p, parents: null, otherParentOnTarget: true }).base, r.prevTip);
    assert.strictEqual(mergedInParent({ ...p, base: null }), null);
    // a base that is a parent but a target the commit is not on: proven false is no rebase either
    assert.strictEqual(decide(r.dir, { ...p, target: 'pr~5' }).base, r.prevTip);
  });
});

describe('the worker hands the executor the proof inputs only when both are known', () => {
  const w = fs.readFileSync(path.join(__dirname, '../website/app/lib/scan-worker.js'), 'utf8');
  it('passes `rebase` only for a push-before base with a stated default branch', () => {
    assert.match(w, /baseSource === BASE_SOURCES\.PUSH_BEFORE && targetBranch \? \{ baseSource, defaultBranch: targetBranch \} : null/);
    assert.match(w, /\.\.\.\(rebase \? \{ rebase \} : \{\}\)/);
  });
});

describe('the events carry what the base IS', () => {
  const sha = 'a'.repeat(40), other = 'b'.repeat(40);
  it('a GitHub push tags push-before, a pull_request event tags pr-base', () => {
    const push = extractGitHubEvent('push', 'd1', { ref: 'refs/heads/f', after: sha, before: other, repository: { full_name: 'o/r' } });
    assert.strictEqual(push.payload.baseSha, other);
    assert.strictEqual(push.payload.baseSource, BASE_SOURCES.PUSH_BEFORE);
    const pr = extractGitHubEvent('pull_request', 'd2', { action: 'synchronize', number: 3, repository: { full_name: 'o/r' }, pull_request: { number: 3, head: { sha, ref: 'f' }, base: { sha: other } } });
    assert.strictEqual(pr.payload.baseSource, BASE_SOURCES.PR_BASE);
    assert.strictEqual(pr.payload.baseSha, other);
  });
  it('a Merjax push is push-before only when the sender says so; a merge-gate request is a merge-base; no base is unknown', () => {
    const body = { eventId: 'e1', eventType: 'push.received', repository: 'o/r', sha, ref: 'refs/heads/f', emittedAt: '2026-11-21T00:00:00Z', baseSha: other };
    const v = (extra) => validatePushPayload({ ...body, ...extra });
    assert.strictEqual(v({}).payload.baseSource, BASE_SOURCES.UNKNOWN);
    assert.strictEqual(v({ baseSource: 'push-before' }).payload.baseSource, BASE_SOURCES.PUSH_BEFORE);
    assert.strictEqual(v({ baseSource: 'push-before', reason: 'merge_gate' }).payload.baseSource, BASE_SOURCES.MERGE_BASE);
    assert.strictEqual(v({ baseSource: 'made-up' }).payload.baseSource, BASE_SOURCES.UNKNOWN);
    assert.strictEqual(v({ baseSha: null, baseSource: 'push-before' }).payload.baseSource, BASE_SOURCES.UNKNOWN);
  });
});
