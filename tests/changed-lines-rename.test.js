/**
 * "In this change" follows git's rename detection (-M50%).
 *
 * Tallrig PR 10224 renamed oldhost-oauth.ts to merjax-oauth.ts (R070). The
 * hosted diff-scoped scan saw a new path with no base text, judged every line
 * changed, and blocked on line 90, byte-identical to the base. Control pair
 * over a REAL git repo: the moved old line is not in the change; a new line
 * in the moved file is.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { changedLines, lineInChange, renameSources } = require('../website/app/lib/changed-lines');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });

describe('rename-aware changed lines', () => {
  let tmp, oldText, newText;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rename-'));
    git(tmp, 'init', '-q');
    git(tmp, 'config', 'user.email', 't@example.invalid');
    git(tmp, 'config', 'user.name', 't');
    const lines = [];
    for (let i = 1; i <= 20; i += 1) lines.push(`const v${i} = process.env.V${i} ?? "http://localhost:30${i}";`);
    oldText = lines.join('\n') + '\n';
    fs.writeFileSync(path.join(tmp, 'oldhost-oauth.ts'), oldText);
    git(tmp, 'add', '-A'); git(tmp, 'commit', '-qm', 'base');
    git(tmp, 'mv', 'oldhost-oauth.ts', 'merjax-oauth.ts');
    // ~70% similar: six of twenty lines edited, one added.
    const edited = lines.map((l, i) => (i % 3 === 0 ? l.replace('const', 'export const') : l));
    edited.push('const brandNew = eval(process.argv[2]);');
    newText = edited.join('\n') + '\n';
    fs.writeFileSync(path.join(tmp, 'merjax-oauth.ts'), newText);
    git(tmp, 'add', '-A'); git(tmp, 'commit', '-qm', 'rename');
  });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('fixture: git itself sees a rename', () => {
    assert.match(git(tmp, 'diff', '-M', '--name-status', 'HEAD~1', 'HEAD'), /^R\d+\toldhost-oauth\.ts\tmerjax-oauth\.ts/);
  });

  it('without the rename source every line is new (the defect)', () => {
    assert.strictEqual(changedLines(undefined, newText), 'all');
  });

  it('the moved old line is not in the change; the new line is', () => {
    const src = renameSources([{ path: 'merjax-oauth.ts', content: newText }], [{ path: 'oldhost-oauth.ts', content: oldText }]);
    assert.ok(src.has('merjax-oauth.ts'));
    const ch = changedLines(src.get('merjax-oauth.ts'), newText);
    assert.strictEqual(lineInChange(ch, 2), false);   // untouched line carried over
    assert.strictEqual(lineInChange(ch, 21), true);   // the added line
    assert.strictEqual(lineInChange(ch, 1), true);    // an edited line
  });

  it('exact move: nothing is new', () => {
    const src = renameSources([{ path: 'b.ts', content: oldText }], [{ path: 'a.ts', content: oldText }]);
    assert.strictEqual(changedLines(src.get('b.ts'), oldText).size, 0);
  });

  it('control: an unrelated new file is not paired and stays wholly new', () => {
    const other = 'completely\ndifferent\ncontent\nhere\n';
    const src = renameSources([{ path: 'x.ts', content: other }], [{ path: 'oldhost-oauth.ts', content: oldText }]);
    assert.strictEqual(src.size, 0);
  });

  it('each source pairs with one new path only', () => {
    const src = renameSources(
      [{ path: 'p.ts', content: oldText }, { path: 'q.ts', content: oldText }],
      [{ path: 'a.ts', content: oldText }]);
    assert.strictEqual(src.size, 1);
  });
});
