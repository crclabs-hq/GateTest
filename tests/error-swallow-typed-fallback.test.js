'use strict';

// error-swallow precision, measured on a large TypeScript repo (2026-10-31):
// 43 blocking catch-noop findings, about 28 of them one of three idioms that
// are not swallowed errors, plus a destructive-then-forget that paired a
// delete in one function with the record in the NEXT function. Every idiom
// below has its firing twin: the quiet case and the case that must still block.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ErrorSwallowModule = require('../src/modules/error-swallow');

async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-typed-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    const checks = [];
    await new ErrorSwallowModule().run({ checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root });
    return checks;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const blocking = (checks, rule) => checks.filter((c) => c.name.startsWith(`error-swallow:${rule}:`) && c.severity === 'error');

describe('error-swallow catch-noop: a response body being released is teardown', () => {
  it('QUIET: `await res.body?.cancel().catch(() => undefined)`', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f(res: Response) {\n  await res.body?.cancel().catch(() => undefined);\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 0);
  });
  it('FIRES: a business `.cancel()` keeps blocking', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f(order: Order) {\n  await order.cancel().catch(() => undefined);\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 1);
  });
});

describe('error-swallow catch-noop: a typed fallback the caller branches on', () => {
  it('QUIET: typed declaration read on the next line', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f() {\n  const mod: unknown = await import("./x").catch(() => null);\n  const fn = (mod as { run?: () => void } | null)?.run;\n  return fn;\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 0);
  });
  it('QUIET: member target that is read later', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f(out: Out, deps: Deps) {\n  if (deps.first) {\n    out.baseSha = await deps.first(out.sha).catch(() => null);\n  }\n  return out.baseSha ?? "none";\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 0);
  });
  it('FIRES: member target that is never read (a swallowed charge)', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f(o: Order) {\n  o.paid = await chargeCard(o).catch(() => null);\n  return o.id;\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 1);
  });
  it('QUIET: `this.x` read by another method of the file', async () => {
    const c = await scan({ 'src/a.ts': 'class A {\n  async load() {\n    this.cfg = await read().catch(() => null);\n  }\n  get() {\n    return this.cfg;\n  }\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 0);
  });
  it('QUIET: single-line `if (c) name = await f().catch(() => null)` then read', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f(c: boolean) {\n  let changes: Files | null | undefined;\n  if (c) changes = await load().catch(() => null);\n  if (changes && changes.files.length) return changes;\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 0);
  });
  it('QUIET: ternary-continued chain assigned to a name that is read', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f(id: string | null) {\n  const owner = id\n    ? db.select()\n      .then((r) => r[0]?.name ?? null)\n      .catch(() => null)\n    : Promise.resolve(null);\n  return owner;\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 0);
  });
  it('FIRES: fire-and-forget bare statement', async () => {
    const c = await scan({ 'src/a.ts': 'export function f(pr: Pr) {\n  triggerCi(pr).catch(() => undefined);\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 1);
  });
  it('FIRES: awaited bare statement whose value is thrown away', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f(run: Run) {\n  await audit("x", run).catch(() => undefined);\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 1);
  });
  it('FIRES: a local assigned and never read', async () => {
    const c = await scan({ 'src/a.ts': 'export async function f() {\n  const r = await send().catch(() => null);\n  return 1;\n}\n' });
    assert.strictEqual(blocking(c, 'catch-noop').length, 1);
  });
});

describe('error-swallow destructive-then-forget: same function only', () => {
  const SAME = [
    'export async function removeVm(vm: Vm) {',
    '  try {',
    '    await destroy(vm.id);',
    '  } catch (err) {',
    '    note(err);',
    '  }',
    '  await db.delete(vms).where(eq(vms.id, vm.id));',
    '}',
    '',
  ].join('\n');
  const NEXT = [
    'export async function stopVm(vm: Vm) {',
    '  try {',
    '    await destroy(vm.id);',
    '  } catch (err) {',
    '    note(err);',
    '  }',
    '}',
    '',
    'export async function sweepOld() {',
    '  await db.delete(slots).where(lte(slots.createdAt, cutoff));',
    '}',
    '',
  ].join('\n');
  it('FIRES: the delete is in the same function', async () => {
    assert.strictEqual(blocking(await scan({ 'src/a.ts': SAME }), 'destructive-then-forget').length, 1);
  });
  it('QUIET: the delete is in the NEXT function', async () => {
    assert.strictEqual(blocking(await scan({ 'src/a.ts': NEXT }), 'destructive-then-forget').length, 0);
  });
  it('QUIET (method form): the delete is in the next method', async () => {
    const src = NEXT.replace('export async function stopVm(vm: Vm) {', 'class A {\n  async stopVm(vm: Vm) {').replace('}\n\nexport async function sweepOld() {', '  }\n  async sweepOld() {').replace(/\n}\n$/, '\n  }\n}\n');
    assert.strictEqual(blocking(await scan({ 'src/a.ts': src }), 'destructive-then-forget').length, 0);
  });
});
