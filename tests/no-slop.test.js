const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const NoSlopModule = require('../src/modules/no-slop');
const { RULES } = NoSlopModule;

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

async function run(projectRoot, config = {}) {
  const result = makeResult();
  await new NoSlopModule().run(result, { projectRoot, ...config });
  return result;
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** Findings of one rule for a single file's content. */
async function rule(tmp, id, rel, content, config) {
  write(tmp, rel, content);
  const r = await run(tmp, config);
  return r.checks.filter((c) => c.name.startsWith(`noSlop:${id}:${rel}:`));
}

const TW = { 'tailwind.config.js': 'module.exports = { content: [] };\n' };
function withTailwind(tmp) { for (const [k, v] of Object.entries(TW)) write(tmp, k, v); }
const jsx = (...lines) => `${lines.join('\n')}\n`;

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-noslop-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('noSlop - todo-marker', () => {
  it('fires: a real comment carries the marker, and names it', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/a.js', 'const x = 1;\n// TODO wire the retry\n');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 2);
    assert.strictEqual(f[0].severity, 'warning');
    assert.match(f[0].message, /"TODO"/);
  });
  it('fires: FIXME in a block comment and "implement later"', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/b.ts', '/* FIXME flaky */\n// will implement later\n');
    assert.strictEqual(f.length, 2);
  });
  it('quiet: the implement form is claudeCompliance\'s', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/a.js', '// TODO: implement\n// FIXME implement\n');
    assert.strictEqual(f.length, 0);
  });
  it('quiet: marker in a string, a template and an identifier', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/a.js', [
      'const a = "TODO: later";', 'const b = `FIXME ${x}`;', 'const todoList = [];', 'const TODO_ITEMS = 1;', 'const mask = "XXX-XXXX"; // XXX-XXXX', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('fires: a tagged marker mid-comment (owner or colon)', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/a.js', '/**\n * Host-neutral. TODO(gluecron): wire the hosted API.\n */\nconst x = 1; // HACK: until the API lands\n');
    assert.strictEqual(f.length, 2);
  });
  it('quiet: a sentence that mentions the word is not a marker', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/a.js', [
      '// emit a source with a TODO command so', '// SKIP / TODO / FIXME count only', '// the list of "TODO" and `FIXME` words', '// process.env.XXX is restored', '// usage: `// TODO fix` is the shape', '/** TODO / FIXME written in a comment */', '// Kotlin TODO("not yet") and TODO() calls', 'const a = 1;', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: test files, markdown and scripts/', async () => {
    write(tmp, 'tests/a.test.js', '// TODO tidy\n');
    write(tmp, 'docs/readme.md', '<!-- TODO -->\n');
    write(tmp, 'scripts/x.js', '// TODO tidy\n');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:todo-marker')).length, 0);
  });
  it('quiet: JSX text is not a comment (claudeCompliance owns it)', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/P.tsx', '<p>TODO write copy</p>\n');
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop - empty-body', () => {
  it('fires: exported declaration, async, arrow and CommonJS forms', async () => {
    write(tmp, 'src/a.js', 'export function a() {}\nexport async function b(x) { /* later */ }\n');
    write(tmp, 'src/b.js', 'export const c = () => {};\nexport const d = async (x) => {\n};\n');
    write(tmp, 'src/c.js', 'module.exports.e = function () {};\nexports.f = () => {};\n');
    const r = await run(tmp);
    const hits = r.checks.filter((c) => c.name.startsWith('noSlop:empty-body:'));
    assert.strictEqual(hits.length, 6);
    assert.ok(hits.every((h) => h.severity === 'error'));
  });
  it('fires: TypeScript return types do not hide it', async () => {
    const f = await rule(tmp, 'empty-body', 'src/a.ts', 'export function a(x: string): Promise<void> {}\n');
    assert.strictEqual(f.length, 1);
  });
  it('quiet: noop and identity names', async () => {
    const f = await rule(tmp, 'empty-body', 'src/a.js', 'export function noop() {}\nexport const identity = () => {};\nexport const voidFn = () => {};\n');
    assert.strictEqual(f.length, 0);
  });
  it('quiet: deactivate in a file that imports vscode (the extension API requires it)', async () => {
    write(tmp, 'a/extension.ts', "import * as vscode from 'vscode';\nexport function activate() { vscode.window.showInformationMessage('x'); }\nexport function deactivate() {}\n");
    write(tmp, 'b/extension.js', "const vscode = require('vscode');\nexports.deactivate = function () {};\nexport function deactivate() {}\n");
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:empty-body:')).length, 0);
  });
  it('fires: deactivate in an ordinary module, and another empty export in a vscode file', async () => {
    const plain = await rule(tmp, 'empty-body', 'src/plain.ts', 'export function deactivate() {}\n');
    assert.strictEqual(plain.length, 1);
    const other = await rule(tmp, 'empty-body', 'src/ext.ts', "import * as vscode from 'vscode';\nexport function dispose() {}\n");
    assert.strictEqual(other.length, 1);
  });
  it('quiet: the name declares the no-op, as a camel or snake segment', async () => {
    const names = ['noopHeartbeat', 'createNoopLogger', 'heartbeat_noop', 'loggerNoop', 'NoOp', 'makeNoOpSink', 'no_op_handler', 'NOOP'];
    const f = await rule(tmp, 'empty-body', 'src/a.ts', `${names.map((n) => `export function ${n}() {}`).join('\n')}\n`);
    assert.strictEqual(f.length, 0);
  });
  it('fires: names that only look like a no-op', async () => {
    const f = await rule(tmp, 'empty-body', 'src/a.ts', ['stopOAuthCleanup', '__resetRevealLimitForTests', 'knoopHandler', 'snoopy', 'noopsy'].map((n) => `export function ${n}() {}`).join('\n') + '\n');
    assert.strictEqual(f.length, 5);
  });
  it('quiet: default parameter values, locals, constructors, catch', async () => {
    const f = await rule(tmp, 'empty-body', 'src/a.js', [
      'export function a(onClose = () => {}) { return onClose; }',
      'function local() {}',
      'const arrow = () => {};',
      'export class K { constructor() {} }',
      'try { go(); } catch {}', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: bodiless overloads, declare signatures and .d.ts', async () => {
    write(tmp, 'src/a.ts', 'export function f(a: string): void;\nexport function f(a: number): void;\nexport function f(a: any): void { go(a); }\nexport declare function g(): void;\n');
    write(tmp, 'src/types.d.ts', 'export function h() {}\n');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:empty-body:')).length, 0);
  });
  it('quiet: a body with a statement', async () => {
    const f = await rule(tmp, 'empty-body', 'src/a.js', 'export function a() { return 1; }\n');
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop - fake-success', () => {
  it('fires: action verb returning bare success, every shape', async () => {
    write(tmp, 'src/a.js', [
      'function validateInput(x) { return true; }',
      'async function sendEmail(m) {', '  return { success: true };', '}',
      'const saveUser = (u) => { return { ok: true }; };',
      'const chargeCard = function () { return Promise.resolve(true); };',
      'const o = { deploy() { return { done: true }; }, publish: () => { return Promise.resolve({ success: true }); } };', ''].join('\n'));
    const r = await run(tmp);
    const hits = r.checks.filter((c) => c.name.startsWith('noSlop:fake-success:'));
    assert.strictEqual(hits.length, 6);
    assert.ok(hits.every((h) => h.severity === 'error'));
    assert.match(hits[0].message, /validateInput/);
  });
  it('fires: line is the function', async () => {
    const f = await rule(tmp, 'fake-success', 'src/a.ts', 'const a = 1;\n\nexport function refundOrder(id: string): boolean {\n  return true;\n}\n');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 3);
  });
  it('fires: expression-bodied arrows that answer success', async () => {
    write(tmp, 'src/a.ts', [
      'export const save = async () => ({ success: true });',
      'const saveB = async () => ({ success: true });',
      'const saveC = () => true;',
      'export const deleteUser = () => Promise.resolve(true);',
      'const sendIt = (m: string): boolean => true',
      'const runJob = () => {', '  return ({ ok: true });', '};', ''].join('\n'));
    const r = await run(tmp);
    const names = r.checks.filter((c) => c.name.startsWith('noSlop:fake-success:')).map((c) => c.message.match(/"(\w+)"/)[1]);
    assert.deepStrictEqual(names.sort(), ['deleteUser', 'runJob', 'save', 'saveB', 'saveC', 'sendIt']);
  });
  it('quiet: expression-bodied arrows that are predicates or do work', async () => {
    const f = await rule(tmp, 'fake-success', 'src/a.ts', [
      'const isEnabled = () => true;', 'const canSave = () => true;', 'const save = () => repo.save();',
      'const saveD = (x) => ({ ...x, success: true });', 'const saveE = (x) => x.ok;', 'const sendF = () => ({ success: true, id: nextId() });', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: predicates answer true on purpose', async () => {
    const f = await rule(tmp, 'fake-success', 'src/a.js', [
      'const isValid = () => { return true; };', 'function hasAccess() { return true; }', 'const canSend = () => { return true; };',
      'function shouldRetry() { return true; }', 'const supportsX = () => { return true; };', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: any other statement in the body', async () => {
    const f = await rule(tmp, 'fake-success', 'src/a.js', 'async function saveUser(u) {\n  await db.insert(u);\n  return true;\n}\nfunction validateX(x) { log(x); return true; }\n');
    assert.strictEqual(f.length, 0);
  });
  it('quiet: runner and checkout are not the verbs run and check', async () => {
    const f = await rule(tmp, 'fake-success', 'src/a.js', 'function runner() { return true; }\nfunction checkout() { return true; }\n');
    assert.strictEqual(f.length, 0);
  });
  it('quiet: health probes and tests', async () => {
    write(tmp, 'src/a.js', 'function checkHealth() { return true; }\nfunction pingServer() { return { ok: true }; }\n');
    write(tmp, 'tests/a.test.js', 'function validateStub() { return true; }\nconst sendMock = () => { return true; };\n');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:fake-success:')).length, 0);
  });
});

describe('noSlop - arbitrary-value', () => {
  const page = jsx('export const A = () => <div className="p-[13px] bg-[#1a2b3c] w-4">x</div>;');
  it('fires: raw length and colour in a Tailwind repo', async () => {
    withTailwind(tmp);
    const f = await rule(tmp, 'arbitrary-value', 'src/A.tsx', page);
    assert.strictEqual(f.length, 2);
    assert.strictEqual(f[0].severity, 'warning');
    assert.match(f[0].message, /p-\[13px\]/);
    assert.match(f[0].message, /spacing\/colour scale/);
  });
  it('quiet: the same class in a repo without Tailwind (the Tailwind gate)', async () => {
    const f = await rule(tmp, 'arbitrary-value', 'src/A.tsx', page);
    assert.strictEqual(f.length, 0);
  });
  it('fires: Tailwind is detected from package.json and from a stylesheet', async () => {
    write(tmp, 'package.json', JSON.stringify({ devDependencies: { tailwindcss: '^3.0.0' } }));
    assert.strictEqual((await rule(tmp, 'arbitrary-value', 'src/A.tsx', page)).length, 2);
    fs.rmSync(path.join(tmp, 'package.json'));
    write(tmp, 'src/app.css', '@tailwind base;\n');
    assert.strictEqual((await rule(tmp, 'arbitrary-value', 'src/A.tsx', page)).length, 2);
  });
  it('quiet: calc, var, minmax, url, grid templates, content, aspect', async () => {
    withTailwind(tmp);
    const f = await rule(tmp, 'arbitrary-value', 'src/A.tsx', jsx(
      'export const A = () => <div className="w-[calc(100%-4px)] bg-[var(--x)] grid-cols-[minmax(0,1fr)] bg-[url(/a.png)] grid-cols-[200px] grid-rows-[10px] content-[10px] aspect-[16px] p-4">x</div>;'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: the class inside a comment', async () => {
    withTailwind(tmp);
    const f = await rule(tmp, 'arbitrary-value', 'src/A.tsx', jsx('// <div className="p-[13px]">', 'export const A = () => <div className="p-4" />;'));
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop - slop-gradient', () => {
  it('fires: purple to blue, either direction', async () => {
    write(tmp, 'src/A.tsx', jsx('export const A = () => <div className="bg-gradient-to-r from-purple-500 to-blue-500" />;'));
    write(tmp, 'src/B.tsx', jsx('export const B = () => <div className="to-purple-600 from-blue-400" />;'));
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:slop-gradient:')).length, 2);
  });
  it('fires: glassmorphism, in class= for html too', async () => {
    const f = await rule(tmp, 'slop-gradient', 'public/a.html', '<div class="backdrop-blur-md bg-white/10 p-4">x</div>\n');
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /glassmorphism/);
  });
  it('quiet: two shades of one hue, blur alone, translucent alone', async () => {
    const f = await rule(tmp, 'slop-gradient', 'src/A.tsx', jsx(
      'export const A = () => <><div className="from-blue-500 to-blue-700" /><div className="from-indigo-500 to-indigo-700" /><div className="backdrop-blur-sm" /><div className="bg-white/80" /></>;'));
    assert.strictEqual(f.length, 0);
  });
  it('fires: classes split across cn() arguments are one attribute', async () => {
    const f = await rule(tmp, 'slop-gradient', 'src/A.tsx', jsx('export const A = () => <div className={cn("from-violet-500", on && "to-sky-500")} />;'));
    assert.strictEqual(f.length, 1);
  });
});

describe('noSlop - emoji-icon', () => {
  it('fires: emoji leading a heading, a button and a list item', async () => {
    write(tmp, 'src/A.tsx', jsx('export const A = () => (', '  <div><h2>🚀 Launch</h2><button>🔥 Go</button><ul><li>✨ Fast</li></ul></div>', ');'));
    const r = await run(tmp);
    const hits = r.checks.filter((c) => c.name.startsWith('noSlop:emoji-icon:'));
    assert.strictEqual(hits.length, 3);
    assert.match(hits[0].message, /<h2>/);
  });
  it('fires: a text node that is only emoji, anywhere', async () => {
    const f = await rule(tmp, 'emoji-icon', 'src/A.tsx', jsx('export const A = () => <section><b>x</b>🎉 🎉</section>;'));
    assert.strictEqual(f.length, 1);
  });
  it('fires: after self-closing tags and closing tags too (the mask keeps them as code)', async () => {
    const f = await rule(tmp, 'emoji-icon', 'src/A.tsx', jsx('export const A = () => <div><Img src="a" alt="" />\n<p>text</p><button>🔥 Go</button></div>;'));
    assert.strictEqual(f.length, 1);
  });
  it('fires: in html', async () => {
    const f = await rule(tmp, 'emoji-icon', 'public/a.html', '<h1>🎯 Goals</h1>\n');
    assert.strictEqual(f.length, 1);
  });
  it('quiet: role=img with aria-label is deliberate', async () => {
    const f = await rule(tmp, 'emoji-icon', 'src/A.tsx', jsx('export const A = () => <span role="img" aria-label="fire">🔥</span>;'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: attribute values, code strings, comments, markdown', async () => {
    write(tmp, 'src/A.tsx', jsx('// <p>🔥 x</p>', 'const s = "<p>🔥 hot</p>";', 'export const A = () => <button aria-label="🔥" title="🔥">Go</button>;'));
    write(tmp, 'docs/a.md', '<p>🔥 hot</p>\n');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:emoji-icon:')).length, 0);
  });
  it('quiet: non-pictographic symbols and legal marks', async () => {
    const f = await rule(tmp, 'emoji-icon', 'src/A.tsx', jsx(
      'export const A = () => <ul><li>✓ done</li><li>× close</li><li>→ next</li><li>• dot</li><li>© 2026 Acme</li><li>™</li></ul>;'));
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop - filler-copy', () => {
  it('fires: filler phrases in text nodes', async () => {
    const f = await rule(tmp, 'filler-copy', 'src/A.tsx', jsx(
      'export const A = () => (<div><h1>Unlock the power of your data</h1><p>We supercharge your team and take it all to the next level.</p></div>);'));
    assert.strictEqual(f.length, 2);
    assert.strictEqual(f[0].severity, 'warning');
  });
  it('fires: in html, a game-changing line', async () => {
    const f = await rule(tmp, 'filler-copy', 'public/a.html', '<p>A game-changing release</p>\n');
    assert.strictEqual(f.length, 1);
  });
  it('quiet: the phrase in a comment, a code string, an attribute', async () => {
    const f = await rule(tmp, 'filler-copy', 'src/A.tsx', jsx(
      '// Unlock the power of data', 'const s = "<p>Unlock the power of x</p>";', 'export const A = () => <Hero title="Unlock the power of data" />;'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: tests, markdown, and "unlocked" as a status word', async () => {
    write(tmp, 'tests/A.test.tsx', '<p>Unlock the power of x</p>\n');
    write(tmp, 'docs/a.md', '<p>Unlock the power of x</p>\n');
    write(tmp, 'src/B.tsx', jsx('export const B = () => <p>Level unlocked, and the door is unlocked</p>;'));
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:filler-copy:')).length, 0);
  });
});

describe('noSlop - multiple-h1', () => {
  it('fires: two h1 in one file, once, at the second', async () => {
    const f = await rule(tmp, 'multiple-h1', 'src/A.tsx', jsx('export const A = () => (', '  <div>', '    <h1>One</h1>', '    <h1>Two</h1>', '    <h1>Three</h1>', '  </div>', ');'));
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 4);
    assert.match(f[0].message, /mutually exclusive/);
  });
  it('quiet: the branches of one ternary', async () => {
    const f = await rule(tmp, 'multiple-h1', 'src/A.tsx', jsx(
      'export const A = ({ a }) => (', '  <div>', '    {a ? <h1>Yes</h1> : <h1>No</h1>}', '    {a ? (<h1>Yes</h1>) : (<h1>No</h1>)}', '  </div>', ');').replace('{a ? (<h1>Yes</h1>) : (<h1>No</h1>)}\n', ''));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: early returns render one heading at a time', async () => {
    const f = await rule(tmp, 'multiple-h1', 'src/A.tsx', jsx(
      'export const A = ({ user }) => {', '  if (!user) return <main><h1>Sign in</h1></main>;', '  return <main><h1>Home</h1></main>;', '};'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: one h1, and h1 in a comment or a string', async () => {
    const f = await rule(tmp, 'multiple-h1', 'src/A.tsx', jsx('// <h1>old</h1>', 'const s = "<h1>x</h1>";', 'export const A = () => <h1>Only</h1>;'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: a design mock is not a page (basename and mocks / __mocks__ segments)', async () => {
    const two = '<h1>One</h1>\n<h1>Two</h1>\n';
    for (const rel of ['docs/x/mock.html', 'docs/x/mock-final.html', 'docs/mocks/a.html', 'src/__mocks__/b.html', 'docs/x/mocks.html']) {
      assert.strictEqual((await rule(tmp, 'multiple-h1', rel, two)).length, 0, rel);
    }
  });
  it('control: app/page.html with two h1 fires, and a name merely containing "mock" is a page', async () => {
    const two = '<h1>One</h1>\n<h1>Two</h1>\n';
    for (const rel of ['app/page.html', 'app/mockingbird.html', 'app/unmocked/page.html', 'app/hammock.html']) {
      assert.strictEqual((await rule(tmp, 'multiple-h1', rel, two)).length, 1, rel);
    }
  });
  it('quiet: the other UI rules skip a mock too, while code rules still read it', async () => {
    write(tmp, 'docs/x/mock.html', '<h2>🚀 Launch</h2>\n<p>Unlock the power of data</p>\n<div class="from-purple-500 to-blue-500"></div>\n');
    write(tmp, 'docs/x/mock.tsx', 'export function a() {}\nexport const B = () => <h2>🚀 Launch</h2>;\n');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => /noSlop:(emoji-icon|filler-copy|slop-gradient):/.test(c.name)).length, 0);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:empty-body:docs/x/mock.tsx')).length, 1);
    assert.match(r.checks.find((c) => c.name === 'noSlop:summary').message, /UI rules in design mocks/);
  });
  it('suppressed: a JSX comment on the previous line', async () => {
    const f = await rule(tmp, 'multiple-h1', 'src/A.tsx', jsx('export const A = () => (', '  <div>', '    <h1>One</h1>', '    {/* no-slop-ok */}', '    <h1>Two</h1>', '  </div>', ');'));
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop - missing-state', () => {
  const fetchOnly = jsx('"use client";', 'export function Users() {', '  const [u, setU] = useState([]);', '  useEffect(() => { fetch("/api/u").then((r) => r.json()).then(setU); }, []);', '  return <ul>{u.map((x) => <li key={x.id}>{x.name}</li>)}</ul>;', '}');
  it('fires: names both missing states', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Users.tsx', fetchOnly);
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /loading and error/);
    assert.strictEqual(f[0].severity, 'warning');
  });
  it('fires: names only the missing one', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Users.tsx', jsx(
      'export function Users() {', '  const { data, isLoading } = useQuery(["u"], load);', '  if (isLoading) return <p>..</p>;', '  return <ul>{data.map((x) => <li key={x}>{x}</li>)}</ul>;', '}'));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /its error state/);
  });
  it('quiet: both states handled', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Users.tsx', jsx(
      'export function Users() {', '  const { data, isLoading, error } = useSWR("/u", get);', '  if (isLoading) return <p>..</p>;', '  if (error) return <p>x</p>;', '  return <ul>{data.map((x) => <li key={x}>{x}</li>)}</ul>;', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: a server component has no hook calls', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/page.tsx', jsx(
      'export default async function Page() {', '  const u = await fetch("/api/u").then((r) => r.json());', '  return <ul>{u.map((x) => <li key={x}>{x}</li>)}</ul>;', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: Next.js route states in the same directory', async () => {
    write(tmp, 'app/users/loading.tsx', 'export default function L() { return <p>..</p>; }\n');
    write(tmp, 'app/users/error.tsx', 'export default function E() { return <p>x</p>; }\n');
    const f = await rule(tmp, 'missing-state', 'app/users/Users.tsx', fetchOnly);
    assert.strictEqual(f.length, 0);
  });
  it('control: loading.tsx alone is not enough', async () => {
    write(tmp, 'app/users/loading.tsx', 'export default function L() { return <p>..</p>; }\n');
    const f = await rule(tmp, 'missing-state', 'app/users/Users.tsx', fetchOnly);
    assert.strictEqual(f.length, 1);
  });
  it('quiet: a "loading" phase named in a string and an error state in a string', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Users.tsx', jsx(
      'export function Users() {', '  const [phase, setPhase] = useState("loading");', '  useEffect(() => { fetch("/u").then(() => setPhase("error")); }, []);', '  return <p>{phase}</p>;', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: lifecycle words count as a loading state (phase, connecting, reconnecting, retry), each alone', async () => {
    for (const word of ['phase', 'connecting', 'reconnecting', 'retry', 'running', 'busy', 'inProgress', 'in_progress']) {
      const f = await rule(tmp, 'missing-state', 'app/u/H.tsx', jsx(
        'export function H() {', `  const [${word}, set] = useState(0);`, '  useEffect(() => { fetch("/u").catch(() => set(1)); }, []);', `  return <p>{${word}}</p>;`, '}'));
      assert.strictEqual(f.length, 1, `${word}: error still missing`);
      assert.doesNotMatch(f[0].message, /loading and/, word);
    }
  });
  it('quiet: failed / unavailable / fallback / cannot_tell / degraded count as an error state, each alone', async () => {
    for (const word of ['unavailable', 'fallback', 'cannot_tell', 'degraded', 'failed']) {
      const f = await rule(tmp, 'missing-state', 'app/u/H.tsx', jsx(
        'export function H() {', '  const [loading, set] = useState(true);', '  useEffect(() => { fetch("/u").then(() => set(false)); }, []);', `  return <p>{loading ? "..." : "${word}"}</p>;`, '}'));
      assert.strictEqual(f.length, 0, word);
    }
  });
  it('control: without those words the same hook still fires, and the message says one file at a time', async () => {
    const f = await rule(tmp, 'missing-state', 'app/u/H.tsx', jsx(
      'export function H() {', '  const [n, set] = useState(0);', '  useEffect(() => { fetch("/u").then(() => set(1)); }, []);', '  return <p>{n}</p>;', '}'));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /one file at a time/);
    assert.match(f[0].fix, /where it is rendered/);
  });
  it('quiet: a component that only POSTs is a mutation, not a data load', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Save.tsx', jsx(
      'export function Save() {', '  const [n, setN] = useState(0);', '  const go = () => fetch("/api/save", { method: "POST", body: "x" });', '  return <button onClick={go}>{n}</button>;', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: a wrapper that forwards fetch(input, init) is not a load', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Step.tsx', jsx(
      'export function useStep() {', '  const [open, setOpen] = useState(false);', '  const go = (input, init) => fetch(input, init);', '  return { go, dialog: open ? <Dialog onClose={() => setOpen(false)} /> : null };', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('control: a GET fetch beside a POST is still a data load', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Both.tsx', jsx(
      'export function Both() {', '  const [n, setN] = useState(0);', '  const go = () => fetch("/api/save", { method: "POST" });', '  const load = () => fetch("/api/list");', '  return <button onClick={go}>{n}</button>;', '}'));
    assert.strictEqual(f.length, 1);
  });
  it('quiet: test files', async () => {
    const f = await rule(tmp, 'missing-state', 'app/users/Users.test.tsx', fetchOnly);
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop - dep-unexplained (real git history)', () => {
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  const pkg = (deps) => JSON.stringify({ name: 'x', version: '1.0.0', dependencies: deps }, null, 2);
  let base;

  beforeEach(() => {
    git(tmp, 'init', '-q');
    write(tmp, 'package.json', pkg({ lodash: '^4.0.0' }));
    git(tmp, 'add', '-A');
    git(tmp, 'commit', '-q', '-m', 'init');
    base = git(tmp, 'rev-parse', 'HEAD');
  });
  const commit = (message) => { git(tmp, 'add', '-A'); git(tmp, 'commit', '-q', '-m', message); };
  const deps = async (config) => (await run(tmp, config)).checks.filter((c) => c.name.startsWith('noSlop:dep-unexplained:'));
  const against = (extra = {}) => ({ _runnerOptions: { against: base }, ...extra });

  it('fires: a new dependency no commit names', async () => {
    write(tmp, 'package.json', pkg({ lodash: '^4.0.0', leftpad: '^1.0.0' }));
    commit('tidy build');
    const f = await deps(against());
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /leftpad/);
    assert.strictEqual(f[0].file, 'package.json');
    assert.strictEqual(f[0].line, 6);
    assert.strictEqual(f[0].severity, 'warning');
  });
  it('quiet: a commit message names it', async () => {
    write(tmp, 'package.json', pkg({ lodash: '^4.0.0', leftpad: '^1.0.0' }));
    commit('add leftpad for the padding in reports');
    assert.strictEqual((await deps(against())).length, 0);
  });
  it('quiet: allowDeps in .gatetest.json modules.noSlop', async () => {
    write(tmp, 'package.json', pkg({ lodash: '^4.0.0', leftpad: '^1.0.0' }));
    commit('tidy build');
    const getModuleConfig = (name) => (name === 'noSlop' ? { allowDeps: ['leftpad'] } : {});
    assert.strictEqual((await deps(against({ getModuleConfig }))).length, 0);
  });
  it('quiet: a version bump of a dependency already at base', async () => {
    write(tmp, 'package.json', pkg({ lodash: '^4.17.0' }));
    commit('bump');
    assert.strictEqual((await deps(against())).length, 0);
  });
  it('quiet: a name that only contains the dependency as part of a word does not count as mentioned', async () => {
    write(tmp, 'package.json', pkg({ lodash: '^4.0.0', left: '^1.0.0' }));
    commit('add leftpad');
    assert.strictEqual((await deps(against())).length, 1);
  });
  it('not checked: no diff base says so and does not crash', async () => {
    git(tmp, 'branch', '-m', 'trunk');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:dep-unexplained:')).length, 0);
    const s = r.checks.find((c) => c.name === 'noSlop:summary');
    assert.match(s.message, /dependency additions not checked: no diff base/);
  });
  it('not checked: an unresolvable base is a note, not a crash', async () => {
    const r = await run(tmp, { _runnerOptions: { against: 'deadbeefdeadbeef' } });
    assert.ok(r.checks.find((c) => c.name === 'noSlop:summary'));
  });
});

describe('noSlop - banned-line (added lines; the full pattern list is in tests/no-slop-diff.test.js)', () => {
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
  const { GateTestConfig } = require('../src/core/config');
  /** A base commit, then `rel` added with a console.log: the banned-line findings for it. */
  async function added(rel) {
    git(tmp, 'init', '-q', '-b', 'trunk');
    write(tmp, 'seed.txt', 'seed\n');
    git(tmp, 'add', '-A'); git(tmp, 'commit', '-q', '-m', 'base'); git(tmp, 'tag', 'base');
    write(tmp, rel, 'export function f() { console.log("x"); }\n');
    git(tmp, 'add', '-A'); git(tmp, 'commit', '-q', '-m', 'change');
    const result = makeResult();
    await new NoSlopModule().run(result, Object.assign(new GateTestConfig(tmp), { _runnerOptions: { against: 'base' } }));
    return result.checks.filter((c) => c.name.startsWith(`noSlop:banned-line:${rel}:`));
  }
  it('fires: an added console.log in src is an error', async () => {
    const f = await added('src/a.js');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'error');
    assert.strictEqual(f[0].line, 1);
    assert.match(f[0].message, /console\.log/);
  });
  it('quiet: the same line under bin/, where console output is the product', async () => {
    assert.strictEqual((await added('bin/tool.js')).length, 0);
  });
  it('quiet: no diff base, and the summary says so', async () => {
    write(tmp, 'src/a.js', 'export function f() { console.log("x"); }\n');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:banned-line:')).length, 0);
    assert.match(r.checks.find((c) => c.name === 'noSlop:summary').message, /banned lines \(no diff base: run with --diff or --since\)/);
  });
});

describe('noSlop - suppression, scope and summary', () => {
  it('suppressed: no-slop-ok on the line or the line above', async () => {
    const f = await rule(tmp, 'todo-marker', 'src/a.js', '// TODO a // no-slop-ok\n// no-slop-ok\n// TODO b\n// TODO c\n');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 4);
  });
  it('summary: counts and an explicit Not checked clause', async () => {
    write(tmp, 'src/a.js', 'export function a() {}\n');
    const r = await run(tmp);
    const s = r.checks.find((c) => c.name === 'noSlop:summary');
    assert.strictEqual(s.passed, true);
    assert.strictEqual(s.severity, 'info');
    assert.match(s.message, /1 file\(s\), 1 issue\(s\)\. Not checked: empty states/);
  });
  it('summary: says Tailwind was not detected when an arbitrary class was skipped', async () => {
    write(tmp, 'src/A.tsx', jsx('export const A = () => <div className="p-[13px]" />;'));
    const s = (await run(tmp)).checks.find((c) => c.name === 'noSlop:summary');
    assert.match(s.message, /arbitrary-value skipped: Tailwind not detected/);
  });
  it('scope: node_modules and fixtures are never read', async () => {
    write(tmp, 'node_modules/p/a.js', 'export function a() {}\n');
    write(tmp, 'fixtures/a.js', 'export function a() {}\n');
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((c) => c.name.startsWith('noSlop:empty-body:')).length, 0);
  });
  it('findings carry file, line, message and fix', async () => {
    const f = await rule(tmp, 'empty-body', 'src/a.js', 'export function a() {}\n');
    assert.strictEqual(f[0].passed, false);
    assert.strictEqual(f[0].file, 'src/a.js');
    assert.ok(f[0].message && f[0].fix);
  });
});

describe('noSlop - invented-social-proof', () => {
  it('fires on a literal rating and review count, quiet on the data-driven twin (full cases: no-slop-proof.test.js)', async () => {
    const hit = await rule(tmp, 'invented-social-proof', 'site/a.html', '<p>★ 4.9 · 340+ reviews</p>\n');
    assert.strictEqual(hit.length, 1);
    assert.strictEqual(hit[0].severity, 'warning');
    const quiet = await rule(tmp, 'invented-social-proof', 'src/b.tsx', 'export const B = ({ r, n }) => <p>★ {r} · {n}+ reviews</p>;\n');
    assert.strictEqual(quiet.length, 0);
  });
});

describe('noSlop - the header and the tests agree on the rules', () => {
  const headerOf = (file) => fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', file), 'utf-8');
  it('header lists exactly the ids and severities in RULES', () => {
    const listed = [...headerOf('no-slop.js').matchAll(/^ \* {3}(error|warning):\s+([a-z0-9-]+)/gm)].map((m) => ({ id: m[2], severity: m[1] }));
    assert.deepStrictEqual(listed, RULES);
  });
  it('every rule id is exercised by a case in this file', () => {
    const self = fs.readFileSync(__filename, 'utf-8');
    for (const { id } of RULES) {
      assert.ok(new RegExp(`describe\\('noSlop - ${id}`).test(self), `${id} has a describe block`);
      assert.ok(self.includes(`noSlop:${id}:`) || self.includes(`'${id}'`), `${id} is exercised`);
    }
  });
  it('is registered in the registry and the full, nuclear and no-slop suites, not quick or standard (licensed, ADR-011)', () => {
    const { BUILT_IN_MODULES } = require('../src/core/registry');
    assert.ok(BUILT_IN_MODULES.noSlop);
    const { GateTestConfig } = require('../src/core/config');
    const cfg = new GateTestConfig(tmp);
    for (const s of ['full', 'nuclear', 'no-slop']) assert.ok(cfg.getSuite(s).includes('noSlop'), s);
    for (const s of ['quick', 'standard']) assert.ok(!cfg.getSuite(s).includes('noSlop'), s);
    for (const name of cfg.getSuite('no-slop')) assert.ok(BUILT_IN_MODULES[name], `${name} is a real module`);
  });
});
