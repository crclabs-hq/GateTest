'use strict';
/**
 * noSlop:banned-line — the added-line hard gate (src/modules/no-slop-diff.js).
 * Every pattern has a fires case and a quiet case, run against a real git
 * repository: a base commit, then the added lines.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');

const NoSlopModule = require('../src/modules/no-slop');
const { GateTestConfig } = require('../src/core/config');
const Diff = require('../src/modules/no-slop-diff');

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}


/** Run the module and return { banned: [check], summary }. */
async function scan(root, config = {}) {
  const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
  const cfg = Object.assign(new GateTestConfig(root), config); // the real config: its default excludePaths are the one list
  await new NoSlopModule().run(result, cfg);
  return {
    banned: result.checks.filter((c) => c.name.startsWith('noSlop:banned-line:')),
    summary: result.checks.find((c) => c.name === 'noSlop:summary').message,
  };
}

/**
 * A repo whose base commit holds `before`, then `after` is written on top
 * (committed unless `commit` is false). Returns the scan against the base.
 */
async function change(before, after, { commit = true } = {}) {
  const root = makeTempDir('gt-noslop-diff-');
  git(root, 'init', '-q', '-b', 'trunk');
  write(root, 'seed.txt', 'seed\n');
  for (const [rel, text] of Object.entries(before)) write(root, rel, text);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base');
  git(root, 'tag', 'base');
  for (const [rel, text] of Object.entries(after)) write(root, rel, text);
  if (commit) { git(root, 'add', '-A'); git(root, 'commit', '-q', '--allow-empty', '-m', 'change'); }
  return scan(root, { _runnerOptions: { against: 'base' } });
}

/** Findings for one added file `rel` holding `text`. */
async function added(rel, text) {
  const r = await change({}, { [rel]: text });
  return r.banned.filter((c) => c.file === rel);
}
const fires = async (rel, text, what) => {
  const f = await added(rel, text);
  assert.ok(f.length >= 1, `expected a finding for ${JSON.stringify(text)}`);
  if (what) assert.ok(f.some((c) => c.message.includes(what)), `message names ${what}: ${f.map((c) => c.message)}`);
  assert.ok(f.every((c) => c.severity === 'error' && !c.passed));
  return f;
};
const quiet = async (rel, text) => {
  const f = await added(rel, text);
  assert.deepStrictEqual(f.map((c) => `${c.line}: ${c.message}`), [], `quiet for ${JSON.stringify(text)}`);
};

describe('noSlop:banned-line - words', () => {
  it('fires on the four markers in a comment, a string and code, any case', async () => {
    await fires('src/a.js', '// TODO: wire this\n', 'TODO');
    await fires('src/b.js', 'const s = "FIXME later";\n', 'FIXME');
    await fires('src/c.js', '// a quick hack\n', 'hack');
    await fires('src/d.js', '/** process.env.XXX goes here */\nexport const x = 1;\n', 'XXX');
  });
  it('fires on the phrases', async () => {
    await fires('src/a.js', 'throw new Error("not implemented");\n', 'not implemented');
    await fires('src/b.js', '// implement later\n', 'implement later');
    await fires('src/c.js', 'export const t = "Lorem Ipsum dolor";\n', 'Lorem Ipsum');
  });
  it('is quiet on longer tokens, regex literals and the word inside an identifier', async () => {
    await quiet('src/a.js', 'export const todoList = [];\nexport const TodoItem = 1;\n');
    await quiet('src/b.js', 'export const mask = "XXXX-XXXX";\nexport const n = 0xXXXX;\n'.replace('0xXXXX', '0xFF'));
    await quiet('src/c.js', 'export const re = /TODO|FIXME|XXX/;\n');
    await quiet('src/d.js', 'export const a = { "0xXXXX": 1, XXXX: 2 };\n');
    await quiet('src/e.js', "export const rule = { id: 'todo-marker', cls: 'no-hack-here' };\n");
    await fires('src/f.js', '// TODO-fix this before release\n', 'TODO');
  });
  it('fires on the stand-in word in a comment and text, quiet as a name', async () => {
    await fires('src/a.js', '// this is a placeholder for the real call\n', 'placeholder');
    await fires('src/b.js', 'export const s = "placeholder text";\n', 'placeholder');
    await quiet('src/c.jsx', 'export const A = () => <input placeholder="Search" />;\n');
    await quiet('src/d.js', 'export const o = { placeholder: "x" };\nexport const c = "placeholder-gray";\n');
    await quiet('src/e.js', 'export const css = "input::placeholder { color: red }";\n');
    await quiet('src/f.js', 'export const f = (el) => el.placeholder;\nexport const g = placeholderSha(1);\n');
    await quiet('src/g.js', 'export const h = ({ placeholder, value }) => [placeholder, value];\n');
    await quiet('src/h.js', 'export const u = "/api/placeholder/1";\n');
    // a quoted identifier-like VALUE is quiet; prose, text nodes and comments still fire
    await quiet('src/i.jsx', 'export const A = () => <Row variant="placeholder" />;\n');
    await quiet('src/j.js', "export const k = { kind: 'placeholder' };\nexport const t = (x) => x.type === \"placeholder\";\n");
    await fires('src/k.js', 'export const rows = "placeholder rows";\n', 'placeholder');
    await fires('src/l.js', 'export const m = "TODO: real placeholder";\n', 'placeholder');
    await fires('src/m.jsx', 'export const A = () => <p>placeholder</p>;\n', 'placeholder');
    await fires('src/n.js', "// kind: 'placeholder'\nexport const z = 1;\n", 'placeholder');
    await fires('src/o.html', '<p>placeholder</p>\n', 'placeholder');
    await quiet('src/p.html', '<div data-variant="placeholder"></div>\n');
  });
});

describe('noSlop:banned-line - directives, any, catch, console', () => {
  it('fires on the TypeScript suppression directives in a comment, quiet on expect-error with a reason', async () => {
    await fires('src/a.ts', '// @ts-ignore\nexport const x: number = 1;\n', '@ts-ignore');
    await fires('src/b.ts', '/* @ts-nocheck */\nexport const y = 2;\n', '@ts-ignore');
    await quiet('src/c.ts', '// @ts-expect-error: the vendor typing is wrong until v3\nexport const z: number = "a" as never;\n');
  });
  it('fires on an `any` annotation in TypeScript only', async () => {
    const f = await fires('src/a.ts', 'export function f(a: any) { return a; }\n', ': any');
    assert.strictEqual(f[0].line, 1);
    await fires('src/b.tsx', 'export const g = (a: any[]) => a;\n', ': any');
    await quiet('src/c.ts', 'export const a: anything = 1;\nexport const b: AnyRecord = {};\n');
    await quiet('src/d.ts', 'export const s = "key: any";\n// : any in a comment\n');
    await quiet('src/e.js', 'export const o = { a: any };\nvar any = 1;\n');
  });
  it('fires on an empty catch, including braces on two added lines', async () => {
    await fires('src/a.js', 'export function f() {\n  try { g(); } catch (e) {}\n}\n', 'empty catch');
    await fires('src/b.js', 'export function f() {\n  try { g(); } catch {}\n}\n', 'empty catch');
    const two = await fires('src/c.js', 'export function f() {\n  try {\n    g();\n  } catch (e) {\n  }\n}\n', 'empty catch');
    assert.strictEqual(two[0].line, 4, 'reported on the catch line');
    await fires('src/d.js', 'export function f() {\n  try { g(); } catch (e) { /* ignore */ }\n}\n', 'empty catch');
  });
  it('is quiet on a catch with a statement, a reasoned comment, or inside a string', async () => {
    await quiet('src/a.js', 'export function f() {\n  try { g(); } catch (e) { return null; }\n}\n');
    await quiet('src/b.js', 'export function f() {\n  try { g(); } catch { /* best effort: the cache is optional */ }\n}\n');
    await quiet('src/c.js', 'export const s = "try { x } catch (e) {}";\n');
    await quiet('src/d.js', 'export function f() {\n  try { g(); } catch (e) {\n    // best effort: the probe may be offline\n  }\n}\n');
  });
  it('fires on console.log, quiet on other console calls, strings, excluded paths and the marker', async () => {
    await fires('src/a.js', 'export function f() { console.log("x"); }\n', 'console.log');
    await fires('src/b.ts', 'export const g = () => console.log(1);\n', 'console.log');
    await quiet('src/c.js', 'export function f() { console.error("x"); console.warn("y"); console.info("z"); }\n');
    await quiet('src/d.js', 'export const s = "console.log(1)";\n// console.log(2)\n');
    await quiet('bin/tool.js', 'console.log("the product");\n');
    await quiet('src/reporters/r.js', 'console.log("the product");\n');
    await quiet('src/e.js', 'export function f() { console.log("x"); } // no-slop-ok: the CLI prints this\n');
  });
  it('a path that only contains an excluded name is not excluded (segments, not substrings)', async () => {
    await fires('src/binary/x.js', 'export function f() { console.log("x"); }\n', 'console.log');
    assert.ok(Diff.underPath('a/bin/x.js', 'bin'));
    assert.ok(!Diff.underPath('a/binary/x.js', 'bin'));
  });
});

describe('noSlop:banned-line - what counts as added', () => {
  it('judges added lines only: an old marker in a touched file is not reported', async () => {
    const before = { 'src/a.js': '// TODO: old\nexport const a = 1;\n' };
    const after = { 'src/a.js': '// TODO: old\nexport const a = 1;\nexport const b = 2;\n' };
    const r = await change(before, after);
    assert.deepStrictEqual(r.banned.map((c) => c.name), []);
    const r2 = await change({}, {});
    assert.deepStrictEqual(r2.banned, []);
  });
  it('reports the new line number of an added marker in a touched file', async () => {
    const r = await change({ 'src/a.js': 'export const a = 1;\n' }, { 'src/a.js': 'export const a = 1;\n// FIXME: b\n' });
    assert.deepStrictEqual(r.banned.map((c) => c.name), ['noSlop:banned-line:src/a.js:2']);
  });
  it('sees uncommitted work and untracked files', async () => {
    const r = await change({ 'src/a.js': 'export const a = 1;\n' }, { 'src/a.js': 'export const a = 1;\n// TODO\n', 'src/n.js': 'export function f() { console.log(1); }\n' }, { commit: false });
    assert.deepStrictEqual(r.banned.map((c) => c.name).sort(), ['noSlop:banned-line:src/a.js:2', 'noSlop:banned-line:src/n.js:1']);
  });
  it('skips test paths, .d.ts, scripts/ and non-code files', async () => {
    const files = {
      'tests/a.test.js': '// TODO\nconsole.log(1);\n',
      'src/types.d.ts': 'export declare const x: any;\n// TODO\n',
      'scripts/tool.js': '// TODO\n',
      'docs/rules.md': 'TODO FIXME placeholder lorem ipsum\n',
      'data.json': '{ "a": "TODO" }\n',
    };
    const r = await change({}, files);
    assert.deepStrictEqual(r.banned.map((c) => c.name), []);
  });
  it('reads script bodies in markup; template text carries the words', async () => {
    const vue = '<template>\n  <p>TODO: copy</p>\n</template>\n<script>\nexport default { m() { console.log(1); } };\n</script>\n';
    const r = await change({}, { 'src/App.vue': vue });
    assert.deepStrictEqual(r.banned.map((c) => c.line).sort(), [2, 5]);
  });
  it('one finding per line, naming every pattern on it', async () => {
    const f = await fires('src/a.js', 'console.log("x"); // TODO\n');
    assert.strictEqual(f.length, 1);
    assert.ok(f[0].message.includes('TODO') && f[0].message.includes('console.log'));
  });
  it('the marker on the line above silences a deliberate case', async () => {
    await quiet('src/a.js', '// no-slop-ok: the word is the subject of this fixture\nexport const s = "TODO";\n');
  });
});

describe('noSlop:banned-line - not checked', () => {
  it('without a diff base it reports nothing and says so in the summary', async () => {
    const tmp = makeTempDir('gt-noslop-diff-');
    git(tmp, 'init', '-q', '-b', 'trunk');
    write(tmp, 'src/a.js', '// TODO\nconsole.log(1);\n');
    git(tmp, 'add', '-A');
    git(tmp, 'commit', '-q', '-m', 'only commit');
    const r = await scan(tmp);
    assert.deepStrictEqual(r.banned, []);
    assert.ok(r.summary.includes(Diff.NO_BASE_NOTE), r.summary);
    assert.ok(r.summary.includes('banned lines (no diff base: run with --diff or --since)'));
  });
  it('with a base the summary has no banned-lines clause', async () => {
    const r = await change({}, { 'src/a.js': 'export const a = 1;\n' });
    assert.ok(!r.summary.includes('banned lines'), r.summary);
  });
});

describe('noSlop:banned-line - the gate blocks (CLI exit code, the CI step)', () => {
  const cli = (root) => {
    try {
      execFileSync('node', [path.join(__dirname, '..', 'bin', 'gatetest.js'), '--module', 'noSlop', '--since', 'base'], { cwd: root, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GATETEST_NO_TELEMETRY: '1', ...tempDirEnv(makeTempDir('gt-noslop-cli-')) } });
      return 0;
    } catch (e) { return e.status; }
  };
  const repo = (text) => {
    const root = makeTempDir('gt-noslop-ci-');
    git(root, 'init', '-q', '-b', 'trunk');
    write(root, 'seed.txt', 'seed\n');
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'base'); git(root, 'tag', 'base');
    write(root, 'src/a.js', text);
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
    return root;
  };
  it('exits non-zero for an added to-do COMMENT alone (the scorer must not soften it) and for console.log', () => {
    assert.notStrictEqual(cli(repo('// TODO: wire this up\nexport const a = 1;\n')), 0);
    assert.notStrictEqual(cli(repo('export function f() { console.log(1); }\n')), 0);
  });
  it('exits 0 for a clean change', () => {
    assert.strictEqual(cli(repo('export const a = 1;\n')), 0);
  });
});

describe('noSlop:banned-line - the patch parser', () => {
  it('reads added line numbers and is not fooled by an added line that looks like a file header', () => {
    const patch = [
      'diff --git a/x.js b/x.js', 'index 1..2 100644', '--- a/x.js', '+++ b/x.js',
      '@@ -2,0 +3,2 @@', '+++ not a header', '+second',
      '@@ -9 +11 @@', '-old', '+new',
      'diff --git a/y.js b/y.js', '--- a/y.js', '+++ b/y.js', '@@ -1,2 +1,0 @@', '-a', '-b',
    ].join('\n');
    const { files } = Diff.parseAddedLines(patch);
    assert.deepStrictEqual([...files.get('x.js')], [3, 4, 11]);
    assert.deepStrictEqual([...files.get('y.js')], []);
    assert.strictEqual(files.size, 2);
  });
});

describe('noSlop:banned-line - the rule list', () => {
  it('is one error rule, kept out of the whole-repo RULES list', () => {
    assert.deepStrictEqual(Diff.DIFF_RULES, [{ id: 'banned-line', severity: 'error' }]);
    assert.ok(!NoSlopModule.RULES.some((r) => r.id === 'banned-line'));
  });
});
