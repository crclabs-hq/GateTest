'use strict';
/**
 * UndefinedRefModule — delegates file collection to BaseModule._collectFiles
 * so --file / --diff incremental scoping (`_incrementalContext.changedFilesAbs`)
 * works instead of re-walking the entire repository on every single-file scan.
 *
 * Evidence: Flywheel Trainer — Nightly run #50 (main at 1b76fda) ran out of its
 * adversarial-mutator wall budget; measuring `--suite quick --file src/ai-loop.js`
 * showed undefinedRef spent 3,427 ms (23% of total) scanning every JS/TS file.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UndefinedRefModule = require('../src/modules/undefined-ref');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function write(root, file, content) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

describe('UndefinedRefModule — incremental --file / --diff scoping via BaseModule._collectFiles', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-uref-inc-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('scans only files in _incrementalContext.changedFilesAbs instead of walking the whole tree', async () => {
    write(tmp, 'src/clean.js', 'const okValue = 1;\nmodule.exports = { value: okValue };\n');
    write(tmp, 'src/untouched-broken.js', 'module.exports = { broken: neverDeclaredElsewhere };\n');
    const mod = new UndefinedRefModule();
    mod._incrementalContext = { changedFilesAbs: new Set([path.join(tmp, 'src/clean.js')]) };
    const result = makeResult();
    await mod.run(result, { projectRoot: tmp });
    const summary = result.checks.find((c) => c.name === 'undefined-ref:summary');
    assert.ok(summary, 'summary check present');
    assert.match(summary.message, /1 file\(s\), 0 issue\(s\)/);
    assert.deepStrictEqual(result.checks.filter((c) => !c.passed), []);
  });

  it('CONTROL: when the broken file IS in changedFilesAbs, it still fires', async () => {
    write(tmp, 'src/clean.js', 'const okValue = 1;\nmodule.exports = { value: okValue };\n');
    write(tmp, 'src/untouched-broken.js', 'module.exports = { broken: neverDeclaredElsewhere };\n');
    const mod = new UndefinedRefModule();
    mod._incrementalContext = { changedFilesAbs: new Set([path.join(tmp, 'src/untouched-broken.js')]) };
    const result = makeResult();
    await mod.run(result, { projectRoot: tmp });
    assert.ok(
      result.checks.some((c) => !c.passed && /neverDeclaredElsewhere/.test(c.name || '')),
      result.checks.map((c) => c.name).join('\n'),
    );
  });

  it('still skips ambient .d.ts files even when named in changedFilesAbs', async () => {
    write(tmp, 'src/ambient.d.ts', 'export const cfg = { handler: ambientOnlyRef };\n');
    const mod = new UndefinedRefModule();
    mod._incrementalContext = { changedFilesAbs: new Set([path.join(tmp, 'src/ambient.d.ts')]) };
    const result = makeResult();
    await mod.run(result, { projectRoot: tmp });
    assert.ok(result.checks.some((c) => c.name === 'undefined-ref:no-files'));
  });
});
