'use strict';
// =============================================================================
// GT-F.81 — the console finding says WHY a debug flag is "not proven off"
// =============================================================================
// PR 7295 (GT-F.18) made a computed global access (`window[fnName]`,
// `globalThis[name]`) void the flag proof and recorded the reason on
// `state.hiddenWhy`; nothing read it, so the finding looked like any other
// leftover. Only the message changes: severity, the other findings and the
// finding's position are the same with and without the reason.
//
// Control pair: the same private `debug` function, with and without a computed
// access in the file; and the same computed access with a console call that
// never asked for a flag proof.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CodeQualityModule = require('../src/modules/code-quality');
const { GateTestConfig } = require('../src/core/config');
const { deliberateConsoleReason } = require('../src/core/console-intent');
const { COMPUTED_ACCESS_WHY } = require('../src/core/js-computed-calls');

const PKG = JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/index.js' });

/** Console findings of src/a.js in a published package: [{ line, severity, message }]. */
async function consoleFindings(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-clog-notproven-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), PKG);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), source);
    const checks = [];
    const result = { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} };
    await new CodeQualityModule().run(result, new GateTestConfig(root));
    return checks
      .filter((c) => !c.passed && /console\.log/.test(c.id) && c.meta.file === 'src/a.js')
      .map((c) => ({ line: c.meta.line, severity: c.meta.severity || 'error', message: c.meta.message }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const PRIVATE = 'function charge(card, debug) {\n  if (debug) console.log(card);\n}\n';
const CALLER = 'export const pay = (c) => charge(c, false);\n';

describe('GT-F.81 — a computed global access that voids the flag proof is named in the message', () => {
  it('window[fnName]: the message carries the reason and the line of the access; severity stays error', async () => {
    const src = `${PRIVATE}${CALLER}export const later = (fnName, x) => window[fnName](x);\n`;
    const [f, ...rest] = await consoleFindings(src);
    assert.strictEqual(rest.length, 0);
    assert.strictEqual(f.line, 2);
    assert.strictEqual(f.severity, 'error');
    assert.ok(f.message.includes(`(not proven off: window[fnName]: ${COMPUTED_ACCESS_WHY}, at line 5)`), f.message);
    assert.strictEqual(f.message.split(' (not proven off')[0], 'console.log/debug/info found at line 2');
  });

  it('globalThis[name]: the same, with its own receiver and line', async () => {
    const src = `${PRIVATE}${CALLER}\nexport const run = (name) => globalThis[name]();\n`;
    const [f] = await consoleFindings(src);
    assert.strictEqual(f.severity, 'error');
    assert.ok(f.message.includes(`(not proven off: globalThis[name]: ${COMPUTED_ACCESS_WHY}, at line 6)`), f.message);
  });

  it('CONTROL: the same function without a computed access — warning, and no added text', async () => {
    const [f] = await consoleFindings(`${PRIVATE}${CALLER}`);
    assert.strictEqual(f.severity, 'warning');
    assert.ok(!f.message.includes('not proven off'), f.message);
    assert.strictEqual(f.message, 'console.log/debug/info found at line 2 — deliberate output: runs only when `debug` is on (opt-in diagnostics)');
  });

  it('CONTROL: a caller that passes a value the file cannot read — an error with no added text', async () => {
    const [f] = await consoleFindings(`${PRIVATE}export const pay = (c) => charge(c, isDev());\n`);
    assert.strictEqual(f.severity, 'error');
    assert.ok(!f.message.includes('not proven off'), f.message);
  });

  it('CONTROL: a computed access in the file, but a console call that never asked for a flag proof — no added text', async () => {
    const src = 'export function a(x) {\n  console.log(x);\n}\nexport const later = (fnName, x) => window[fnName](x);\n';
    const [f] = await consoleFindings(src);
    assert.strictEqual(f.severity, 'error');
    assert.ok(!f.message.includes('not proven off'), f.message);
  });

  it('CONTROL: a computed access, but the function is exported (refused before any caller is read) — no added text', async () => {
    const [f] = await consoleFindings(`export ${PRIVATE}export const later = (fnName, x) => window[fnName](x);\n`);
    assert.strictEqual(f.severity, 'error');
    assert.ok(!f.message.includes('not proven off'), f.message);
  });

  it('a lookup table (`handlers[type](x)`) is not a computed global access — warning, no added text', async () => {
    const [f] = await consoleFindings(`${PRIVATE}${CALLER}export const go = (type, x) => handlers[type](x);\n`);
    assert.strictEqual(f.severity, 'warning');
    assert.ok(!f.message.includes('not proven off'), f.message);
  });

  it('only the message differs: severity and position equal the same code with the access renamed to a lookup', async () => {
    const withAccess = (await consoleFindings(`${PRIVATE}${CALLER}export const later = (fnName, x) => window[fnName](x);\n`))[0];
    const lookup = (await consoleFindings(`${PRIVATE}export const pay = (c) => charge(c, isDev());\nexport const later = (fnName, x) => table[fnName](x);\n`))[0];
    assert.strictEqual(withAccess.line, lookup.line);
    assert.strictEqual(withAccess.severity, lookup.severity);
    assert.strictEqual(withAccess.message.split(' (not proven off')[0], lookup.message);
  });
});

describe('GT-F.81 — console-intent hands the reason on through `out`', () => {
  const lines = (s) => s.split('\n');
  const callAt = (src) => {
    const ls = lines(src);
    const index = ls.findIndex((l) => l.includes('console.log'));
    return { ls, index, col: ls[index].indexOf('console') };
  };

  it('out.notProven is { kind, line, why } when a computed access voided the proof', () => {
    const { ls, index, col } = callAt(`${PRIVATE}${CALLER}export const later = (fnName, x) => window[fnName](x);\n`);
    const out = {};
    assert.strictEqual(deliberateConsoleReason(ls, ls, index, col, { out }), null);
    assert.strictEqual(out.notProven.kind, 'computed-global-access');
    assert.strictEqual(out.notProven.line, 5);
    assert.ok(out.notProven.why.includes(COMPUTED_ACCESS_WHY));
  });

  it('CONTROL: out.notProven is null with no computed access, and a deliberate call returns its reason as before', () => {
    const { ls, index, col } = callAt(`${PRIVATE}${CALLER}`);
    const out = {};
    assert.match(deliberateConsoleReason(ls, ls, index, col, { out }), /opt-in diagnostics/);
    assert.strictEqual(out.notProven, null);
  });

  it('CONTROL: without `out` the return value is the same', () => {
    const { ls, index, col } = callAt(`${PRIVATE}${CALLER}export const later = (fnName, x) => window[fnName](x);\n`);
    assert.strictEqual(deliberateConsoleReason(ls, ls, index, col), null);
  });
});
