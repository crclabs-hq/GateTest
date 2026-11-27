// crossFileTaint control pair (2026-11-23, issue 27238). Merjax PR 10055, pulls.tsx:2758:
//   {state === "ready" && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />}
// `state` is request input but only picks whether the element renders; the injected
// value is a module constant. Only what sits inside the attribute's braces is injected.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');

async function sinks(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-dom-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/page.tsx'), src);
    const checks = [];
    await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const page = (jsx) => 'const READY_STYLES = `.a { color: red; }`;\n'
  + 'app.get("/pulls", async (c) => {\n  const state = c.req.query("state") || "open";\n  const q = c.req.query("q");\n'
  + `  return c.html(\n    <div>\n      ${jsx}\n    </div>\n  );\n});\n`;

describe('crossFileTaint dom-inject: a name read only in the guard before the element is quiet', () => {
  it('the real line: state === "ready" && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />', async () => {
    assert.deepStrictEqual(await sinks(page('{state === "ready" && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />}')), []);
  });
  it('a ternary guard and a name in the children, not the attribute', async () => {
    assert.deepStrictEqual(await sinks(page('{state ? <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} /> : null}')), []);
    assert.deepStrictEqual(await sinks(page('<div dangerouslySetInnerHTML={{ __html: READY_STYLES }}>{state}</div>')), []);
  });
});

describe('crossFileTaint dom-inject: the value inside the attribute still fires', () => {
  it('the three shapes from the issue', async () => {
    assert.deepStrictEqual(await sinks(page('{state === "ready" && <div dangerouslySetInnerHTML={{ __html: state }} />}')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('{state === "ready" && <div dangerouslySetInnerHTML={{ __html: `${state}` }} />}')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('<div dangerouslySetInnerHTML={{ __html: state === "a" ? q : "" }} />')), ['taint:sink:dom-inject']);
  });
  it('a direct user value (q) and an attribute that does not close on the line', async () => {
    assert.deepStrictEqual(await sinks(page('<div dangerouslySetInnerHTML={{ __html: q }} />')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(page('{state && <div dangerouslySetInnerHTML={{\n __html: q }} />}')), ['taint:sink:dom-inject']);
  });
  it('two elements on one line: a tainted value in either one fires', async () => {
    const two = '<><style dangerouslySetInnerHTML={{ __html: READY_STYLES }} /><div dangerouslySetInnerHTML={{ __html: state }} /></>';
    assert.deepStrictEqual(await sinks(page(two)), ['taint:sink:dom-inject']);
    const guarded = '<>{state === "a" && <style dangerouslySetInnerHTML={{ __html: READY_STYLES }} />}{q === "b" && <div dangerouslySetInnerHTML={{ __html: state }} />}</>';
    assert.deepStrictEqual(await sinks(page(guarded)), ['taint:sink:dom-inject']);
  });
  it('innerHTML assignment is unchanged', async () => {
    assert.deepStrictEqual(await sinks('app.get("/x", (req, res) => {\n  const v = req.query.v;\n  el.innerHTML = v;\n});\n'), ['taint:sink:dom-inject']);
  });
});
