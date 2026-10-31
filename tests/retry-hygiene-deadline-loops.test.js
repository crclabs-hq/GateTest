// retryHygiene: a for(;;) / while(true) whose body checks elapsed time or an
// AbortSignal and exits is bounded. Shape from Tallrig
// services/orchestrator/src/process-manager.test.ts:129 (issue #17805):
//   if (done(logs) || Date.now() - started > ms) return logs;
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const RetryHygieneModule = require('../src/modules/retry-hygiene');

async function unbounded(rel, lines) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rh-dl-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), lines.join('\n') + '\n');
    const checks = [];
    await new RetryHygieneModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('retry-hygiene:unbounded-loop:')).length;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('retryHygiene: elapsed-time and abort bounds (#17805)', () => {
  it('QUIET: Date.now() - started > ms, then return (the Tallrig shape)', async () => {
    assert.strictEqual(await unbounded('src/wait.ts', [
      'async function logsUntil(ms, done) {',
      '  const started = Date.now();',
      '  for (;;) {',
      '    const logs = await fetch(url);',
      '    if (done(logs) || Date.now() - started > ms) return logs;',
      '    await sleep(10);',
      '  }',
      '}',
    ]), 0);
  });
  it('QUIET: elapsed >= budget, then throw', async () => {
    assert.strictEqual(await unbounded('src/b.ts', [
      'async function poll(budgetMs) {',
      '  let elapsed = 0;',
      '  while (true) {',
      '    const r = await fetch(url);',
      '    if (r.ok) return r;',
      '    if (elapsed >= budgetMs) throw new Error("gave up");',
      '    elapsed += 50; await sleep(50);',
      '  }',
      '}',
    ]), 0);
  });
  it('QUIET: AbortSignal checked and thrown on', async () => {
    assert.strictEqual(await unbounded('src/c.ts', [
      'async function loop(signal) {',
      '  for (;;) {',
      '    if (signal.aborted) throw new Error("aborted");',
      '    await fetch(url, { signal });',
      '  }',
      '}',
    ]), 0);
  });
  it('FIRES: for(;;) with no exit at all', async () => {
    assert.strictEqual(await unbounded('src/d.ts', [
      'async function spin() {',
      '  for (;;) {',
      '    await fetch(url);',
      '    await sleep(10);',
      '  }',
      '}',
    ]), 1);
  });
  it('FIRES: a clock read that never decides an exit does not bound the loop', async () => {
    assert.strictEqual(await unbounded('src/e.ts', [
      'async function spin() {',
      '  for (;;) {',
      '    const t = Date.now() - started;',
      '    console.warn(t > 5);',
      '    await fetch(url);',
      '  }',
      '}',
    ]), 1);
  });
  it('FIRES: start reset inside the loop is not a bound (review D2)', async () => {
    assert.strictEqual(await unbounded('src/f.ts', [
      'async function f() {',
      '  while (true) {',
      '    const start = Date.now();',
      '    if (Date.now() - start > 5000) { return; }',
      '    await fetch(u);',
      '  }',
      '}',
    ]), 1);
  });
  it('FIRES: a signal from a local controller nothing aborts (review D3)', async () => {
    assert.strictEqual(await unbounded('src/g.ts', [
      'async function f() {',
      '  const signal = new AbortController().signal;',
      '  while (true) {',
      '    if (signal.aborted) { return; }',
      '    await fetch(u);',
      '  }',
      '}',
    ]), 1);
  });
  it('FIRES: elapsed/budget never defined nor advanced (review D5)', async () => {
    assert.strictEqual(await unbounded('src/h.ts', [
      'async function f() {',
      '  while (true) {',
      '    try { return await fetch(u); } catch (e) { if (elapsed > budget) { break; } }',
      '  }',
      '}',
    ]), 1);
  });
  it('FIRES: a signal aliased from a local controller nothing aborts (re-review)', async () => {
    assert.strictEqual(await unbounded('src/i.ts', [
      'async function f() {',
      '  const ctrl = new AbortController();',
      '  const signal = ctrl.signal;',
      '  while (true) {',
      '    if (signal.aborted) { return; }',
      '    await fetch(u);',
      '  }',
      '}',
    ]), 1);
  });
  it('QUIET: a signal aliased from a local controller that is aborted', async () => {
    assert.strictEqual(await unbounded('src/j.ts', [
      'async function f() {',
      '  const ctrl = new AbortController();',
      '  const signal = ctrl.signal;',
      '  setTimeout(() => ctrl.abort(), 5000);',
      '  while (true) {',
      '    if (signal.aborted) { return; }',
      '    await fetch(u);',
      '  }',
      '}',
    ]), 0);
  });
});
