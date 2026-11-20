// crossFileTaint: a sanitiser is recognised by its BODY, never its name
// (merjax.com claude-deploy.tsx:1290, jsonForScript into a script element).
// Quiet: a real script escaper into a script sink (also through a wrapper and
// across files), a real HTML escaper into innerHTML text. Fires: a no-op named
// escapeHtml, JSON.stringify alone, partial escapers, a non-global replace, an
// escaper in the wrong context, and an entity escape inside a URL attribute.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { blankCalls } = require('../src/core/escape-sanitisers');

async function sinks(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-esc-'));
  try {
    for (const [rel, src] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), src);
    }
    const checks = [];
    await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const JSON_FOR_SCRIPT = `const ESCAPES: Array<[string, string]> = [
  ['<', '\\\\u003c'], ['>', '\\\\u003e'], ['&', '\\\\u0026'], ['\\u2028', '\\\\u2028'], ['\\u2029', '\\\\u2029'],
];
export function jsonForScript(value: unknown): string {
  let out = JSON.stringify(value);
  for (const [from, to] of ESCAPES) out = out.split(from).join(to);
  return out;
}
`;
const HTML_ESCAPER = `export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
`;
const page = (imp, sinkBody) => `${imp}\napp.get('/x', (req, res) => {\n  const id = req.query.id;\n${sinkBody}\n});\n`;
const SCRIPT_SINK = (call) => `  const el = (
    <script
      nonce="n"
      dangerouslySetInnerHTML={{ __html: \`const ID = \${${call}};\` }}
    />
  );`;
const importFrom = (name, file) => `import { ${name} } from '${file}';`;

describe('crossFileTaint escapers by body: quiet', () => {
  it('jsonForScript (table-driven split/join) into a script element, across files', async () => {
    const out = await sinks({ 'src/lib/json-for-script.ts': JSON_FOR_SCRIPT, 'src/routes/p.tsx': page(importFrom('jsonForScript', '../lib/json-for-script'), SCRIPT_SINK('jsonForScript(id)')) });
    assert.deepStrictEqual(out, []);
  });
  it('a wrapper whose parameter only reaches jsonForScript (detailScript shape)', async () => {
    const wrapper = `function detailScript(loopId: string): string {\n  return \`(function(){ const ID = \${jsonForScript(loopId)}; })()\`;\n}\n`;
    const out = await sinks({ 'src/lib/json-for-script.ts': JSON_FOR_SCRIPT, 'src/routes/p.tsx': page(importFrom('jsonForScript', '../lib/json-for-script'), `${wrapper}  const el = (\n    <script\n      dangerouslySetInnerHTML={{ __html: detailScript(id) }}\n    />\n  );`) });
    assert.deepStrictEqual(out, []);
  });
  it('escapeHtml (replace chain) into innerHTML text', async () => {
    const out = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = "<p>" + escapeHtml(id) + "</p>";') });
    assert.deepStrictEqual(out, []);
  });
  it('escapeHtml with a lookup-table callback', async () => {
    const src = `const MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };\nexport const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => MAP[c]);\n`;
    const out = await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = `<b title="${escapeHtml(id)}">`;') });
    assert.deepStrictEqual(out, []);
  });
  it('a multi-line replace chain (return s on its own line)', async () => {
    const src = "export function escapeHtml(s) {\n  return s\n    .replace(/&/g, '&amp;')\n    .replace(/</g, '&lt;')\n    .replace(/>/g, '&gt;')\n    .replace(/\"/g, '&quot;');\n}\n";
    assert.deepStrictEqual(await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = `<p title="${escapeHtml(id)}">`;') }), []);
  });
  it('a callback that looks up an inline object', async () => {
    const src = "export const escapeHtml = (s) => s.replace(/[&<>\"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]));\n";
    assert.deepStrictEqual(await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = "<p>" + escapeHtml(id) + "</p>";') }), []);
  });
  it('an & < > only escaper in HTML text context', async () => {
    const src = "export function escapeHtml(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }\n";
    assert.deepStrictEqual(await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), "  el.innerHTML = '<p>' + escapeHtml(id) + '</p>';") }), []);
  });
  it('a body that cannot be judged (delegates to a library) keeps the name rule', async () => {
    const src = "import he from 'he';\nexport function escapeHtml(s) { return he.encode(s); }\n";
    assert.deepStrictEqual(await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = "<p>" + escapeHtml(id) + "</p>";') }), []);
  });
});

describe('crossFileTaint escapers by body: fires', () => {
  const fires = ['taint:sink:dom-inject'];
  const html = (fn) => sinks({ 'src/lib/escape.js': fn, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = "<p>" + escapeHtml(id) + "</p>";') });
  it('a fake escapeHtml(s){return s}', async () => {
    assert.deepStrictEqual(await html('export function escapeHtml(s) { return s; }\n'), fires);
  });
  it('a fake escapeHtml whose replacements are discarded', async () => {
    assert.deepStrictEqual(await html("export function escapeHtml(s) { s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;'); return s; }\n"), fires);
  });
  it('a partial escaper (< only)', async () => {
    assert.deepStrictEqual(await html("export function escapeHtml(s) { return s.replace(/</g, '&lt;'); }\n"), fires);
  });
  it('a non-global string replace', async () => {
    assert.deepStrictEqual(await html("export function escapeHtml(s) { return s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('\"', '&quot;'); }\n"), fires);
  });
  it('an escape whose replacement value is the character itself', async () => {
    assert.deepStrictEqual(await html("export function escapeHtml(s) { return s.replace(/&/g, '\\u0026').replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/\"/g, '\\u0022'); }\n"), fires);
  });
  it('JSON.stringify alone into a script element', async () => {
    const fn = 'export function jsonForScript(v) { return JSON.stringify(v); }\n';
    const out = await sinks({ 'src/lib/j.ts': fn, 'src/routes/p.tsx': page(importFrom('jsonForScript', '../lib/j'), SCRIPT_SINK('jsonForScript(id)')) });
    assert.deepStrictEqual(out, fires);
  });
  it('JSON.stringify with only < escaped', async () => {
    const fn = "export function jsonForScript(v) { return JSON.stringify(v).replace(/</g, '\\\\u003c'); }\n";
    const out = await sinks({ 'src/lib/j.ts': fn, 'src/routes/p.tsx': page(importFrom('jsonForScript', '../lib/j'), SCRIPT_SINK('jsonForScript(id)')) });
    assert.deepStrictEqual(out, fires);
  });
  it('jsonForScript output used as an attribute value in HTML text (context differs)', async () => {
    const out = await sinks({ 'src/lib/json-for-script.ts': JSON_FOR_SCRIPT, 'src/routes/p.js': page(importFrom('jsonForScript', '../lib/json-for-script'), '  el.innerHTML = `<a href=${jsonForScript(id)}>x</a>`;') });
    assert.deepStrictEqual(out, fires);
  });
  it('a real HTML escaper inside a script element', async () => {
    const out = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.tsx': page(importFrom('escapeHtml', '../lib/escape'), SCRIPT_SINK('escapeHtml(id)')) });
    assert.deepStrictEqual(out, fires);
  });
  it('a real HTML escaper inside an href (javascript: survives)', async () => {
    const out = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = `<a href="${escapeHtml(id)}">x</a>`;') });
    assert.deepStrictEqual(out, fires);
  });
  it('a wrapper that also lets the raw parameter through', async () => {
    const wrapper = 'function detailScript(loopId) {\n  return `${jsonForScript(loopId)} ${loopId}`;\n}\n';
    const out = await sinks({ 'src/lib/json-for-script.ts': JSON_FOR_SCRIPT, 'src/routes/p.tsx': page(importFrom('jsonForScript', '../lib/json-for-script'), `${wrapper}  const el = (\n    <script\n      dangerouslySetInnerHTML={{ __html: detailScript(id) }}\n    />\n  );`) });
    assert.deepStrictEqual(out, fires);
  });
  it('an & < > only escaper inside an attribute value', async () => {
    const src = "export function escapeHtml(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }\n";
    assert.deepStrictEqual(await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = `<p title="${escapeHtml(id)}">`;') }), fires);
  });
  it('an href built by string concatenation', async () => {
    const out = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), `  el.innerHTML = '<a href="' + escapeHtml(id) + '">x</a>';`) });
    assert.deepStrictEqual(out, fires);
  });
  it('an inline event handler, template and concatenation forms', async () => {
    const t = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), "  el.innerHTML = `<b onclick=\"go('${escapeHtml(id)}')\">x</b>`;") });
    const c = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), `  el.innerHTML = "<b onclick=\\"go('" + escapeHtml(id) + "')\\">x</b>";`) });
    assert.deepStrictEqual([t, c], [fires, fires]);
  });
  it('an escaper whose pair table is a let (mutable)', async () => {
    const src = "let ESC = [['&', '&amp;'], ['<', '&lt;'], ['>', '&gt;'], ['\"', '&quot;']];\nexport function escapeHtml(s) {\n  let out = s;\n  for (const [from, to] of ESC) out = out.split(from).join(to);\n  return out;\n}\n";
    assert.deepStrictEqual(await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = "<p>" + escapeHtml(id) + "</p>";') }), fires);
  });
  it('an escaped operand next to a raw request value on the same sink line', async () => {
    const out = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = "<p>" + escapeHtml(id) + req.query.other + "</p>";') });
    assert.deepStrictEqual(out, fires);
  });
  it('an & < > " escaper inside a SINGLE-quoted attribute (it does not escape the apostrophe)', async () => {
    const t = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), "  el.innerHTML = `<a title='${escapeHtml(id)}'>x</a>`;") });
    const c = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), `  el.innerHTML = "<a title='" + escapeHtml(id) + "'>x</a>";`) });
    assert.deepStrictEqual([t, c], [fires, fires]);
  });
  it('an HTML escaper inside a style element (entities do not protect CSS)', async () => {
    const out = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = `<style>.a{color:${escapeHtml(id)}}</style>`;') });
    assert.deepStrictEqual(out, fires);
  });
  it('an unquoted attribute value', async () => {
    const out = await sinks({ 'src/lib/escape.ts': HTML_ESCAPER, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), '  el.innerHTML = `<a title=${escapeHtml(id)}>x</a>`;') });
    assert.deepStrictEqual(out, fires);
  });
});

describe('crossFileTaint escapers by body: single-quote control and cost', () => {
  it('an escaper that also escapes the apostrophe is sound in a single-quoted attribute', async () => {
    const src = "export function escapeHtml(s) { return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\"/g, '&quot;').replace(/'/g, '&#39;'); }\n";
    const out = await sinks({ 'src/lib/escape.js': src, 'src/routes/p.js': page(importFrom('escapeHtml', '../lib/escape'), "  el.innerHTML = `<a title='${escapeHtml(id)}'>x</a>`;") });
    assert.deepStrictEqual(out, []);
  });
  it('blankCalls is linear in the line (f(x) repeated, and unclosed calls)', async () => {
    for (const unit of ['f(x) ', 'f(']) {
      await assertNotSuperlinear(assert, `blankCalls ${unit}`, (n) => { const line = unit.repeat(n); return () => blankCalls(line, () => true); }, { sizes: [5000, 40000] });
    }
    assert.strictEqual(blankCalls('a(b) c(d)', () => true), '0000 0000');
  });
});
