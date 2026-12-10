'use strict';
/**
 * noSlop:banned-line — the added-line hard gate (src/modules/no-slop-diff.js).
 * Every pattern has a fires case and a quiet case, run against a real git
 * repository: a base commit, then the added lines.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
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

// One pre-seeded real git repo (with `seed.txt` committed and tagged `base`),
// copied per test case via fs.cpSync to avoid repeating `git init` + base commit.
let tplBase = null;
before(() => {
  tplBase = makeTempDir('gt-noslop-tpl-');
  git(tplBase, 'init', '-q', '-b', 'trunk');
  write(tplBase, 'seed.txt', 'seed\n');
  git(tplBase, 'add', '-A');
  git(tplBase, 'commit', '-q', '-m', 'base');
  git(tplBase, 'tag', 'base');
});
after(() => { if (tplBase) fs.rmSync(tplBase, { recursive: true, force: true }); });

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
async function change(beforeFiles, afterFiles, { commit = true } = {}) {
  const root = makeTempDir('gt-noslop-diff-');
  if (Object.keys(beforeFiles).length === 0 && tplBase) {
    fs.cpSync(tplBase, root, { recursive: true });
  } else {
    git(root, 'init', '-q', '-b', 'trunk');
    write(root, 'seed.txt', 'seed\n');
    for (const [rel, text] of Object.entries(beforeFiles)) write(root, rel, text);
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'base');
    git(root, 'tag', 'base');
  }
  for (const [rel, text] of Object.entries(afterFiles)) write(root, rel, text);
  if (commit) { git(root, 'add', '-A'); git(root, 'commit', '-q', '--allow-empty', '-m', 'change'); }
  return scan(root, { _runnerOptions: { against: 'base' } });
}

function assertFires(findings, text, what) {
  assert.ok(findings.length >= 1, `expected a finding for ${JSON.stringify(text)}`);
  if (what) assert.ok(findings.some((c) => c.message.includes(what)), `message names ${what}: ${findings.map((c) => c.message)}`);
  assert.ok(findings.every((c) => c.severity === 'error' && !c.passed));
  return findings;
}
function assertQuiet(findings, text) {
  assert.deepStrictEqual(findings.map((c) => `${c.line}: ${c.message}`), [], `quiet for ${JSON.stringify(text)}`);
}

/** Check a batch of distinct added files in one real git commit + scan. */
async function checkBatch(cases) {
  const files = {};
  for (const c of cases) files[c.rel] = c.text;
  const r = await change({}, files);
  const byFile = {};
  for (const c of cases) {
    const f = r.banned.filter((x) => x.file === c.rel);
    if (c.kind === 'fires') byFile[c.rel] = assertFires(f, c.text, c.what);
    else assertQuiet(f, c.text);
  }
  return byFile;
}
const F = (rel, text, what) => ({ kind: 'fires', rel, text, what });
const Q = (rel, text) => ({ kind: 'quiet', rel, text });

/** Findings for one added file `rel` holding `text`. */
async function added(rel, text) {
  const r = await change({}, { [rel]: text });
  return r.banned.filter((c) => c.file === rel);
}
const fires = async (rel, text, what) => assertFires(await added(rel, text), text, what);
const quiet = async (rel, text) => assertQuiet(await added(rel, text), text);

describe('noSlop:banned-line - words', () => {
  it('fires on the four markers in a comment, a string and code, any case', async () => {
    await checkBatch([
      F('src/a.js', '// TODO: wire this\n', 'TODO'),
      F('src/b.js', 'const s = "FIXME later";\n', 'FIXME'),
      F('src/c.js', '// a quick hack\n', 'hack'),
      F('src/d.js', '/** process.env.XXX goes here */\nexport const x = 1;\n', 'XXX'),
    ]);
  });
  it('fires on the phrases', async () => {
    await checkBatch([
      F('src/a.js', 'throw new Error("not implemented");\n', 'not implemented'),
      F('src/b.js', '// implement later\n', 'implement later'),
      F('src/c.js', 'export const t = "Lorem Ipsum dolor";\n', 'Lorem Ipsum'),
    ]);
  });
  it('is quiet on longer tokens, regex literals and the word inside an identifier', async () => {
    await checkBatch([
      Q('src/a.js', 'export const todoList = [];\nexport const TodoItem = 1;\n'),
      Q('src/b.js', 'export const mask = "XXXX-XXXX";\nexport const n = 0xXXXX;\n'.replace('0xXXXX', '0xFF')),
      Q('src/c.js', 'export const re = /TODO|FIXME|XXX/;\n'),
      Q('src/d.js', 'export const a = { "0xXXXX": 1, XXXX: 2 };\n'),
      Q('src/e.js', "export const rule = { id: 'todo-marker', cls: 'no-hack-here' };\n"),
      F('src/f.js', '// TODO-fix this before release\n', 'TODO'),
    ]);
  });
  it('fires on the stand-in word in a comment and text, quiet as a name', async () => {
    await checkBatch([
      F('src/a.js', '// this is a placeholder for the real call\n', 'placeholder'),
      F('src/b.js', 'export const s = "placeholder text";\n', 'placeholder'),
      Q('src/c.jsx', 'export const A = () => <input placeholder="Search" />;\n'),
      Q('src/d.js', 'export const o = { placeholder: "x" };\nexport const c = "placeholder-gray";\n'),
      Q('src/e.js', 'export const css = "input::placeholder { color: red }";\n'),
      Q('src/f.js', 'export const f = (el) => el.placeholder;\nexport const g = placeholderSha(1);\n'),
      Q('src/g.js', 'export const h = ({ placeholder, value }) => [placeholder, value];\n'),
      Q('src/h.js', 'export const u = "/api/placeholder/1";\n'),
      // a quoted identifier-like VALUE is quiet; prose, text nodes and comments still fire
      Q('src/i.jsx', 'export const A = () => <Row variant="placeholder" />;\n'),
      Q('src/j.js', "export const k = { kind: 'placeholder' };\nexport const t = (x) => x.type === \"placeholder\";\n"),
      F('src/k.js', 'export const rows = "placeholder rows";\n', 'placeholder'),
      F('src/l.js', 'export const m = "TODO: real placeholder";\n', 'placeholder'),
      F('src/m.jsx', 'export const A = () => <p>placeholder</p>;\n', 'placeholder'),
      F('src/n.js', "// kind: 'placeholder'\nexport const z = 1;\n", 'placeholder'),
      F('src/o.html', '<p>placeholder</p>\n', 'placeholder'),
      Q('src/p.html', '<div data-variant="placeholder"></div>\n'),
    ]);
  });
});

describe('noSlop:banned-line - directives, any, catch, console', () => {
  it('fires on the TypeScript suppression directives in a comment, quiet on expect-error with a reason', async () => {
    await checkBatch([
      F('src/a.ts', '// @ts-ignore\nexport const x: number = 1;\n', '@ts-ignore'),
      F('src/b.ts', '/* @ts-nocheck */\nexport const y = 2;\n', '@ts-ignore'),
      Q('src/c.ts', '// @ts-expect-error: the vendor typing is wrong until v3\nexport const z: number = "a" as never;\n'),
    ]);
  });
  it('fires on an `any` annotation in TypeScript only', async () => {
    const res = await checkBatch([
      F('src/a.ts', 'export function f(a: any) { return a; }\n', ': any'),
      F('src/b.tsx', 'export const g = (a: any[]) => a;\n', ': any'),
      Q('src/c.ts', 'export const a: anything = 1;\nexport const b: AnyRecord = {};\n'),
      Q('src/d.ts', 'export const s = "key: any";\n// : any in a comment\n'),
      Q('src/e.js', 'export const o = { a: any };\nvar any = 1;\n'),
    ]);
    assert.strictEqual(res['src/a.ts'][0].line, 1);
  });
  it('fires on an empty catch, including braces on two added lines', async () => {
    const res = await checkBatch([
      F('src/a.js', 'export function f() {\n  try { g(); } catch (e) {}\n}\n', 'empty catch'),
      F('src/b.js', 'export function f() {\n  try { g(); } catch {}\n}\n', 'empty catch'),
      F('src/c.js', 'export function f() {\n  try {\n    g();\n  } catch (e) {\n  }\n}\n', 'empty catch'),
      F('src/d.js', 'export function f() {\n  try { g(); } catch (e) { /* ignore */ }\n}\n', 'empty catch'),
    ]);
    assert.strictEqual(res['src/c.js'][0].line, 4, 'reported on the catch line');
  });
  it('is quiet on a catch with a statement, a reasoned comment, or inside a string', async () => {
    await checkBatch([
      Q('src/a.js', 'export function f() {\n  try { g(); } catch (e) { return null; }\n}\n'),
      Q('src/b.js', 'export function f() {\n  try { g(); } catch { /* best effort: the cache is optional */ }\n}\n'),
      Q('src/c.js', 'export const s = "try { x } catch (e) {}";\n'),
      Q('src/d.js', 'export function f() {\n  try { g(); } catch (e) {\n    // best effort: the probe may be offline\n  }\n}\n'),
    ]);
  });
  it('fires on console.log, quiet on other console calls, strings, excluded paths and the marker', async () => {
    await checkBatch([
      F('src/a.js', 'export function f() { console.log("x"); }\n', 'console.log'),
      F('src/b.ts', 'export const g = () => console.log(1);\n', 'console.log'),
      Q('src/c.js', 'export function f() { console.error("x"); console.warn("y"); console.info("z"); }\n'),
      Q('src/d.js', 'export const s = "console.log(1)";\n// console.log(2)\n'),
      Q('bin/tool.js', 'console.log("the product");\n'),
      Q('src/reporters/r.js', 'console.log("the product");\n'),
      Q('src/e.js', 'export function f() { console.log("x"); } // no-slop-ok: the CLI prints this\n'),
    ]);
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

describe('noSlop:banned-line - the gate blocks (CLI exit code, the CI step)', { concurrency: 2 }, () => {
  const cli = (root) => new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'lib', 'first-party-cli.js'), '--module', 'noSlop', '--since', 'base'], { cwd: root, encoding: 'utf-8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1', ...tempDirEnv(makeTempDir('gt-noslop-cli-')) } }, (err) => {
      if (!err) return resolve(0);
      if (typeof err.code === 'number') return resolve(err.code);
      reject(err);
    });
  });
  const repo = (text) => {
    const root = makeTempDir('gt-noslop-ci-');
    fs.cpSync(tplBase, root, { recursive: true });
    write(root, '.gatetest.json', '{"owner":"crclabs-hq"}\n'); // a marker only; the entitlement comes from first-party-cli.js, as in our CI (ADR-011)
    write(root, 'src/a.js', text);
    git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'change');
    return root;
  };
  it('exits non-zero for an added to-do COMMENT alone (the scorer must not soften it) and for console.log', async () => {
    const [rcTodo, rcLog] = await Promise.all([
      cli(repo('// TODO: wire this up\nexport const a = 1;\n')),
      cli(repo('export function f() { console.log(1); }\n')),
    ]);
    assert.notStrictEqual(rcTodo, 0);
    assert.notStrictEqual(rcLog, 0);
  });
  it('exits 0 for a clean change', async () => {
    assert.strictEqual(await cli(repo('export const a = 1;\n')), 0);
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
