// Control pairs for four false-positive causes measured in
// docs/precision/*-detail.json (holdout verdicts) and the estate-a verdicts.
// Each QUIET row is the idiom the judge called a false positive; each FIRE row
// is the real shape beside it, which must still be reported.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AccessibilityModule = require('../src/modules/accessibility');
const MoneyFloatModule = require('../src/modules/money-float');
const { errorDetailLeak } = require('../src/core/disclosure-rules');
const { GateTestConfig } = require('../src/core/config');

async function failing(Mod, files, idRe) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-fpb-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"p","version":"1.0.0"}\n');
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    await new Mod().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} }, new GateTestConfig(root));
    return checks.filter((c) => !c.passed && idRe.test(c.id));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const page = (body) => `<html lang="en"><body><main>\n${body}\n</main></body></html>\n`;

describe('a11y:img-alt: a tag whose attribute set the template engine splices in', () => {
  it('QUIET: <img src=... {{ rendition.attrs }}> (wagtail: attrs carry alt)', async () => {
    const f = await failing(AccessibilityModule, { 'a/edit.html': page('<img src="{{ r.url }}" {{ rendition.attrs }}>') }, /img-alt/);
    assert.strictEqual(f.length, 0);
  });
  it('FIRE: a plain <img src> with no alt and no spliced attributes', async () => {
    const f = await failing(AccessibilityModule, { 'a/edit.html': page('<img src="{{ r.url }}">') }, /img-alt/);
    assert.strictEqual(f.length, 1);
  });
});

describe('a11y:reduced-motion-css: the stylesheet must actually declare motion', () => {
  const quiet = {
    'comment': '/* we avoid animation and transition here */\n.a { color: red; }\n',
    'none': '.a { animation: none; transition: none; }\n',
    'zero': '.a { transition: 0s; transition-duration: 0ms; }\n',
    'custom property name': ':root { --animation-note: 1; }\n.a { color: red; }\n',
  };
  for (const [name, css] of Object.entries(quiet)) {
    it(`QUIET: ${name}`, async () => {
      assert.strictEqual((await failing(AccessibilityModule, { 'styles/a.css': css }, /reduced-motion-css/)).length, 0);
    });
  }
  const fire = {
    'transition shorthand': '.a { transition: opacity 0.3s ease; }\n',
    'animation shorthand': '.a { animation: spin 1s linear infinite; }\n',
    'prefixed': '.a { -webkit-transition: all 1s; }\n',
    'tailwind @apply': '.a { @apply transition-colors; }\n',
  };
  for (const [name, css] of Object.entries(fire)) {
    it(`FIRE: ${name}`, async () => {
      assert.strictEqual((await failing(AccessibilityModule, { 'styles/a.css': css }, /reduced-motion-css/)).length, 1);
    });
  }
  it('QUIET: motion with a prefers-reduced-motion guard in the file', async () => {
    const css = '.a { transition: opacity 1s; }\n@media (prefers-reduced-motion: reduce) { .a { transition: none; } }\n';
    assert.strictEqual((await failing(AccessibilityModule, { 'styles/a.css': css }, /reduced-motion-css/)).length, 0);
  });
});

describe('money-float:arithmetic: minor units divided by 100 and formatted in the same expression', () => {
  const run = (code) => failing(MoneyFloatModule, { 'app/p.tsx': `export const P = ({ price }) => {\n${code}\n};\n` }, /money-float:arithmetic/);
  it('QUIET: {(price.unitAmount / 100).toFixed(2)}', async () => {
    assert.strictEqual((await run('  return <p>{(price.unitAmount / 100).toFixed(2)}</p>;')).length, 0);
  });
  it('FIRE: the division is assigned, not formatted', async () => {
    assert.strictEqual((await run('  const total = price.unitAmount / 100;\n  return total;')).length, 1);
  });
  it('FIRE: a divisor other than 100 is arithmetic on a float', async () => {
    assert.strictEqual((await run('  const half = (price.unitAmount / 3).toFixed(2);\n  return half;')).length, 1);
  });
});

describe('error-detail-leak: a message narrowed to a validation error type', () => {
  const leak = (code) => errorDetailLeak('src/api/x.js', code.split('\n')).length;
  it('QUIET: instanceof z.ZodError (namespaced class)', () => {
    assert.strictEqual(leak("app.post('/x', (req, res) => {\n  try { s.parse(req.body); } catch (err) {\n    if (err instanceof z.ZodError) return res.status(400).json({ error: err.message });\n    throw err;\n  }\n});"), 0);
  });
  it("QUIET: error.name === 'ValidationError'", () => {
    assert.strictEqual(leak("catch (error) {\n  if (error.name === 'ValidationError') {\n    return res.status(400).json({ message: error.message });\n  }\n}"), 0);
  });
  it('FIRE: an unguarded caught message returned in the body', () => {
    assert.strictEqual(leak("app.get('/x', async (req, res) => {\n  try { await db.q(); } catch (err) {\n    res.status(500).json({ error: err.message });\n  }\n});"), 1);
  });
  for (const [what, guard] of [["a non-error subject (item.name === 'Admin')", "item.name === 'Admin'"], ["err.name === 'TypeError'", "err.name === 'TypeError'"], ["err.name === 'SequelizeDatabaseError' (message carries SQL)", "err.name === 'SequelizeDatabaseError'"]]) {
    it(`FIRE: ${what} is no narrowing`, () => {
      assert.strictEqual(leak(`catch (err) {\n  if (${guard}) {\n    return res.status(500).json({ error: err.message });\n  }\n}`), 1);
    });
  }
  it("FIRE: a name test against plain 'Error' is no narrowing", () => {
    assert.strictEqual(leak("catch (error) {\n  if (error.name === 'Error') {\n    return res.status(500).json({ message: error.message });\n  }\n}"), 1);
  });
});
