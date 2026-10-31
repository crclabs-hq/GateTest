// syntax: a `*.workflow.js` script is an async function BODY in its runtime, so
// a top-level `return` / `await` is valid there. The same body in an ordinary
// module is still an error, and a real syntax error in a workflow script still
// fails. docs/ is NOT exempted: a broken docs script is reported.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SyntaxModule = require('../src/modules/syntax');

async function failures(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-syn-wf-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    await new SyntaxModule().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root, getModuleConfig() { return {}; }, get() { return null; } });
    return checks.filter((c) => !c.p && c.n.startsWith('syntax:')).map((c) => c.n);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const BODY = 'const r = await Promise.resolve(1);\nreturn { r };\n';

describe('syntax: workflow scripts are function bodies', () => {
  it('QUIET: top-level return and await in docs/**/x.workflow.js', async () => {
    assert.deepStrictEqual(await failures({ 'docs/handoff/audit.workflow.js': BODY }), []);
  });
  it('QUIET: `export const meta = {...}` followed by a top-level return (the shape the runtime reads)', async () => {
    const src = "export const meta = { name: 'x', phases: [{ title: 'A' }] }\nconst CTX = `\nexport const notCode = 1\n`\nconst r = await Promise.resolve(CTX);\nreturn { r };\n";
    assert.deepStrictEqual(await failures({ 'docs/handoff/meta.workflow.js': src }), []);
  });
  it('FIRES: an import in a workflow script (not a shape the runtime accepts)', async () => {
    assert.deepStrictEqual(await failures({ 'docs/handoff/imp.workflow.js': "import x from 'y';\nreturn x;\n" }), ['syntax:docs/handoff/imp.workflow.js']);
  });
  it('FIRES: export of a non-declaration is still an error', async () => {
    assert.deepStrictEqual(await failures({ 'docs/handoff/e.workflow.js': "export { a };\nreturn 1;\n" }), ['syntax:docs/handoff/e.workflow.js']);
  });
  it('FIRES: a real syntax error inside a workflow script', async () => {
    assert.deepStrictEqual(await failures({ 'docs/handoff/bad.workflow.js': 'const x = ;\nreturn x;\n' }), ['syntax:docs/handoff/bad.workflow.js']);
  });
  it('FIRES: the same top-level return in an ordinary module (same package, not a workflow)', async () => {
    assert.deepStrictEqual(await failures({ 'docs/handoff/plain.js': BODY }), ['syntax:docs/handoff/plain.js']);
  });
});
