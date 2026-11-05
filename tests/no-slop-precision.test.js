const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const NoSlopModule = require('../src/modules/no-slop');

// Fixture words are built by concatenation so this file never trips the banned-line gate itself.
const TODO = 'TO' + 'DO';
const IMPLEMENT_ME = 'implement' + ' me';

async function findings(root, id, rel, content, extra = {}) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  for (const [k, v] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(root, k)), { recursive: true });
    fs.writeFileSync(path.join(root, k), v);
  }
  const checks = [];
  await new NoSlopModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root });
  return checks.filter((c) => c.name.startsWith(`noSlop:${id}:${rel}:`));
}

const j = (...l) => `${l.join('\n')}\n`;
let tmp;
beforeEach(() => { tmp = makeTempDir('no-slop-prec-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('noSlop precision - empty-body documented no-ops', () => {
  it('quiet: a body comment that says the emptiness is intended', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', j('// Backwards-compatible no-op: index.ts still calls this.', 'export function stopCleanup(): void {', '  // intentionally empty - no in-memory state to clean up', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: a JSDoc above that gives the reason', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', j('/** Kept for existing tests; limits are persistent now and need no reset. */', 'export function resetForTests(): void {}'));
    assert.strictEqual(f.length, 0);
  });
  it('control: no comment still fires, severity error', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', 'export function saveUser() {}\n');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'error');
  });
  it('control: a to-do-style note is not a reason', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', j('// Saves the user.', 'export function saveUser() {', `  // ${IMPLEMENT_ME}`, '}'));
    assert.strictEqual(f.length, 1);
    const g = await findings(tmp, 'empty-body', 'src/b.ts', j(`// ${TODO}: no-op for now until billing is wired`, 'export function chargeUser() {}'));
    assert.strictEqual(g.length, 1);
  });
  it('control: a comment two blank lines above is not attached', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', j('// intentionally empty, nothing to do here', '', 'export function saveUser() {}'));
    assert.strictEqual(f.length, 1);
  });
});

describe('noSlop precision - todo-marker', () => {
  it('quiet: marker words inside a multi-line template literal', async () => {
    const f = await findings(tmp, 'todo-marker', 'src/a.ts', j('export function readme(name: string) {', '  return `# ${name}', '', '> A project.', '', `${TODO}: Describe it.`, '', '\\`\\`\\`bash', `# ${TODO}: Add steps`, '\\`\\`\\`', '`;', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: a backtick-quoted marker inside a JSDoc', async () => {
    const f = await findings(tmp, 'todo-marker', 'src/a.ts', j('/**', ' * Read from the stripped source, so', ` * \`// ${TODO}: check the user\` is not a check.`, ' */', 'export const x = 1;'));
    assert.strictEqual(f.length, 0);
  });
  it('control: a real owned comment line still fires', async () => {
    const f = await findings(tmp, 'todo-marker', 'src/a.ts', j('export const x = 1;', `      // ${TODO}(craig): attach the rate once pricing is set.`));
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 2);
  });
  it('control: a real comment after a template literal on the page still fires', async () => {
    const f = await findings(tmp, 'todo-marker', 'src/a.ts', j('const s = `a ${1} b`;', `// ${TODO}: fix this`));
    assert.strictEqual(f.length, 1);
  });
});

describe('noSlop precision - multiple-h1', () => {
  it('quiet: h1 in separate components of one file', async () => {
    const f = await findings(tmp, 'multiple-h1', 'src/A.tsx', j('const A = () => (', '  <div><h1>One</h1></div>', ');', 'const B = () => (', '  <div><h1>Two</h1></div>', ');', 'export default B;'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: sibling Show branches', async () => {
    const f = await findings(tmp, 'multiple-h1', 'src/A.tsx', j('export default function A() {', '  return (', '    <main>', '      <Show when={a()}>', '        <h1>Idle</h1>', '      </Show>', '      <Show when={b()}>', '        <div><h1>Gone</h1></div>', '      </Show>', '    </main>', '  );', '}'));
    assert.strictEqual(f.length, 0);
  });
  it('control: two h1 in one component\'s single return fire', async () => {
    const f = await findings(tmp, 'multiple-h1', 'src/A.tsx', j('export default function A() {', '  return (', '    <main>', '      <h1>One</h1>', '      <h1>Two</h1>', '    </main>', '  );', '}'));
    assert.strictEqual(f.length, 1);
  });
  it('control: an h1 in a Show and one outside any Show fire', async () => {
    const f = await findings(tmp, 'multiple-h1', 'src/A.tsx', j('export default function A() {', '  return (', '    <main>', '      <h1>Always</h1>', '      <Show when={a()}>', '        <h1>Sometimes</h1>', '      </Show>', '    </main>', '  );', '}'));
    assert.strictEqual(f.length, 1);
  });
});

describe('noSlop precision - arbitrary-value', () => {
  const TW = { 'tailwind.config.js': 'module.exports = { content: [] };\n' };
  const page = (cls) => `export const A = () => <div className="${cls}">x</div>;\n`;
  it('fires with the token: p-[16px] -> p-4', async () => {
    const f = await findings(tmp, 'arbitrary-value', 'src/A.tsx', page('p-[16px]'), TW);
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /use p-4/);
  });
  it('fires: radius, font size, negative margin and a variant keep their prefix', async () => {
    const f = await findings(tmp, 'arbitrary-value', 'src/A.tsx', page('rounded-[8px] text-[14px] -mt-[8px] md:gap-[24px]'), TW);
    assert.deepStrictEqual(f.map((x) => x.message.split('use ')[1]), ['rounded-lg', 'text-sm', '-mt-2', 'md:gap-6']);
  });
  it('fires on a hex the project theme defines, naming its token', async () => {
    const f = await findings(tmp, 'arbitrary-value', 'src/A.tsx', page('bg-[#0a0a0b]'), { 'src/app.css': '@import "tailwindcss";\n@theme {\n  --color-ink: #0A0A0B;\n}\n' });
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /use bg-ink/);
  });
  it('fires off the scale: p-[13px], mt-[13px], bg-[#1a2b3c], text-[13.5px], rgb()', async () => {
    const f = await findings(tmp, 'arbitrary-value', 'src/A.tsx', page('p-[13px] mt-[13px] bg-[#1a2b3c] text-[13.5px] bg-[rgb(1,2,3)]'), TW);
    assert.strictEqual(f.length, 5);
    for (const x of f) assert.match(x.message, /off the spacing\/colour scale: use the nearest step or add a token/);
  });
  it('fires h-[320px] and suggests h-80', async () => {
    const f = await findings(tmp, 'arbitrary-value', 'src/A.tsx', page('h-[320px]'), TW);
    assert.match(f[0].message, /use h-80/);
  });
  it('quiet: effects, viewport units, calc, arbitrary properties, grids, url', async () => {
    const f = await findings(tmp, 'arbitrary-value', 'src/A.tsx', page('blur-[120px] backdrop-blur-[12px] drop-shadow-[0_0_8px_red] shadow-[0_0_10px_#000] max-h-[78vh] w-[50%] w-[calc(100%-2rem)] [mask-image:linear-gradient(black,transparent)] grid-cols-[200px_1fr] bg-[url(/a.png)]'), TW);
    assert.strictEqual(f.length, 0);
  });
  it('quiet: not a Tailwind repo, even for p-[16px]', async () => {
    const f = await findings(tmp, 'arbitrary-value', 'src/A.tsx', page('p-[16px]'));
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop precision - missing-state vocabulary', () => {
  const comp = (body) => j("import { useEffect, useState } from 'react';", 'export function V() {', '  const [d, setD] = useState(null);', ...body, '  return <div>{String(d)}</div>;', '}');
  it('quiet: a "reading" status and a fail( call', async () => {
    const f = await findings(tmp, 'missing-state', 'src/V.tsx', comp(["  const [s, setS] = useState('reading');", '  const fail = (m) => setS(m);', '  useEffect(() => { fetch("/a").then((r) => r.json()).then(setD).catch(() => fail("down")); }, []);']));
    assert.strictEqual(f.length, 0);
  });
  it('control: a fetch with neither a loading nor an error state still fires', async () => {
    const f = await findings(tmp, 'missing-state', 'src/V.tsx', comp(['  useEffect(() => { fetch("/a").then((r) => r.json()).then(setD); }, []);']));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /loading and error/);
  });
});

describe('noSlop precision - empty-body: every parameter deliberately unused', () => {
  it('quiet: type-level assertion and ignore-everything callbacks (underscore params)', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', j('export function assertIs<T>(_arg: T): void {}', 'export const anyProcessor: P = (_schema, _ctx) => {', '  // empty schema accepts anything', '};', 'export const useDebugValue = (_v: unknown, _f?: (v: unknown) => string): void => {};'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: "this hook currently does nothing" above a stub', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', j('// Define to avoid errors. This hook currently does nothing.', 'export const useThing = (value) => {};'));
    assert.strictEqual(f.length, 0);
  });
  it('control: real parameters, a mixed list or none still fire', async () => {
    for (const [i, body] of ['export function saveUser(user) {}', 'export function saveUser(_ctx, user) {}', 'export function saveUser() {}'].entries()) {
      const f = await findings(tmp, 'empty-body', `src/c${i}.ts`, `${body}\n`);
      assert.strictEqual(f.length, 1, body);
    }
  });
});

// Adversarial review of #8033 (2026-11-05): three loopholes real slop slipped through.
describe('noSlop precision - review counterexamples stay caught', () => {
  it('fires: an action-named empty function with only _-named parameters', async () => {
    const f = await findings(tmp, 'empty-body', 'src/pay.ts', j('export function chargeCard(_amount: number) {}', 'export const sendEmail = async (_to: string) => {};'));
    assert.strictEqual(f.length, 2);
  });
  it('quiet: a non-action helper whose parameters are all unused', async () => {
    const f = await findings(tmp, 'empty-body', 'src/types.ts', 'export function assertType<T>(_value: T) {}\n');
    assert.strictEqual(f.length, 0);
  });
  it('fires: a "kept for later" comment is not a reason', async () => {
    const f = await findings(tmp, 'empty-body', 'src/a.ts', j('export function exportReport() {', '  /* kept for later, wire it up for now */', '}'));
    assert.strictEqual(f.length, 1);
  });
  it('fires: a marker comment on the line after a multi-line template literal', async () => {
    const f = await findings(tmp, 'todo-marker', 'src/a.ts', j('const a = `hello ${x}', 'world`;', `// ${TODO} fix this`, 'export const b = a;'));
    assert.strictEqual(f.length, 1);
  });
  it('quiet: the marker word inside a regex literal', async () => {
    const f = await findings(tmp, 'todo-marker', 'src/a.ts', j('const a = `t`;', `export const re = /${TODO}/;`));
    assert.strictEqual(f.length, 0);
  });
});

describe('noSlop precision - empty event handlers with unused parameters', () => {
  it('fires: handle*/on* handlers and names carrying an action word', async () => {
    const f = await findings(tmp, 'empty-body', 'src/ui.ts', j('export function handleRefund(_e: Event) {}', 'export function onClick(_e: Event) {}', 'export function cardCharge(_x: number) {}'));
    assert.strictEqual(f.length, 3);
  });
  it('quiet: a type-assertion helper is still a deliberate no-op', async () => {
    const f = await findings(tmp, 'empty-body', 'src/t.ts', 'export function assertIs<T>(_arg: T) {}\n');
    assert.strictEqual(f.length, 0);
  });
});
