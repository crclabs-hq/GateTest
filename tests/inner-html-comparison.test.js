'use strict';
// =============================================================================
// innerHTML — a comparison READS the property; only an assignment is a sink
// =============================================================================
// rails guides/assets/javascripts/@hotwired--turbo.js:2711 (verdict #40,
// 2026-10-24):
//
//     if (element.innerHTML == newElement.innerHTML) {
//
// blocked as `quality:innerHTML assignment detected`. codeQuality's sink was
// `/\.innerHTML\s*=/`, which `==` satisfies; security's own copy already
// said `=(?!=)`. The sink is now one definition, INNER_HTML_ASSIGN_RE in
// src/core/inner-html-safety.js, used by both rules and by the safety proof.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CodeQualityModule = require('../src/modules/code-quality');
const SecurityModule = require('../src/modules/security');
const { GateTestConfig } = require('../src/core/config');
const { TestResult } = require('../src/core/runner');

async function innerHtmlLines(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-innerhtml-cmp-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'page.js'), source);
    const q = [];
    await new CodeQualityModule().run({ addCheck(id, passed, meta) { q.push({ id, passed, meta: meta || {} }); }, addInfo() {} }, new GateTestConfig(root));
    const sec = new TestResult('security', { projectRoot: root });
    sec.start();
    await new SecurityModule().run(sec, { projectRoot: root });
    return {
      quality: q.filter((c) => !c.passed && /innerHTML/.test(c.id)).map((c) => c.meta.line),
      security: sec.checks.filter((c) => !c.passed && /^security:innerHTML/.test(c.name)).map((c) => c.line),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('innerHTML sink — one definition for both rules', () => {
  it('silent in both: the turbo comparison `a.innerHTML == b.innerHTML` and `===`', async () => {
    const r = await innerHtmlLines('export function same(a, b) {\n  if (a.innerHTML == b.innerHTML) return true\n  return a.innerHTML === b.innerHTML\n}\n');
    assert.deepStrictEqual(r, { quality: [], security: [] });
  });

  it('POSITIVE CONTROL: an assignment of input fires in both, with or without spaces', async () => {
    const r = await innerHtmlLines('export function show(el, html) {\n  el.innerHTML = html\n  el.innerHTML=html\n}\n');
    assert.deepStrictEqual(r, { quality: [2, 3], security: [2, 3] });
  });

  it('POSITIVE CONTROL: a comparison does not vouch for an assignment on the same line', async () => {
    const r = await innerHtmlLines('export function sync(a, b, data) {\n  if (a.innerHTML == b.innerHTML) a.innerHTML = data\n}\n');
    assert.deepStrictEqual(r, { quality: [2], security: [2] });
  });

  it('the rules share the sink object, not two copies', () => {
    const { INNER_HTML_ASSIGN_RE } = require('../src/core/inner-html-safety');
    const pattern = new GateTestConfig(os.tmpdir()).getModuleConfig('codeQuality').forbiddenPatterns.find((p) => /innerHTML/.test(p.message)).pattern;
    assert.strictEqual(pattern.source, INNER_HTML_ASSIGN_RE.source);
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'security.js'), 'utf8');
    assert.ok(!/regex:\s*\/\\\.innerHTML/.test(src), 'security.js declares its own innerHTML regex');
  });
});
