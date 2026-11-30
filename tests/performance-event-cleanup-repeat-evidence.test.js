// perf:event-cleanup fires only on evidence the registration repeats. Page-init
// (a setup function called once) is quiet; the same function handed to a
// repeating handler fires. Each QUIET sits beside the POSITIVE that differs in
// the one fact the rule reads.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PerformanceModule = require('../src/modules/performance');

function run(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-repeat-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new PerformanceModule()._checkMemoryLeakPatterns(root, {
      addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); },
    });
    return checks.filter((c) => !c.passed && c.name.startsWith('perf:event-cleanup:')).map((c) => c.name).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('perf:event-cleanup — repeat evidence of the caller', () => {
  it('POSITIVE: an exported start() handed to a turbo:load handler elsewhere re-runs on every visit', () => {
    const src = 'export function start() {\n    document.addEventListener("click", didClick, true)\n    document.addEventListener("submit", didSubmitForm, true)\n    document.addEventListener("ajax:before", didSubmitRemoteElement)\n}';
    const index = 'import { start } from "./ujs"\ndocument.addEventListener("turbo:load", start)\n';
    assert.deepStrictEqual(run({ 'app/javascript/activestorage/ujs.js': src, 'app/javascript/activestorage/index.js': index }), ['perf:event-cleanup:app/javascript/activestorage/ujs.js']);
  });

  const el3 = "export function init(el) {\n  el.addEventListener('a', x);\n  el.addEventListener('b', y);\n  el.addEventListener('c', z);\n}";
  const call = (event) => ({ 'src/t.js': el3, 'src/caller.js': `import { init } from './t.js'; window.addEventListener('${event}', () => init(window));` });

  it('QUIET: init(el) called with window once, from a load handler (page-init, no evidence it re-runs)', () => {
    assert.deepStrictEqual(run(call('load')), []);
  });
  it('POSITIVE pair: the same call from a resize handler repeats', () => {
    assert.deepStrictEqual(run(call('resize')), ['perf:event-cleanup:src/t.js']);
  });
});
