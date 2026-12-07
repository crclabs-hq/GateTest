'use strict';
/**
 * cfg-taint false positives measured per pack on 2026-11-29 (contact-form-7,
 * wordpress-seo; judgements: 5 findings, all FP):
 *   1. `<a href="#${id}">` is a same-page fragment, not a redirect or XSS URL.
 *   2. A hit at line 1 of a minified bundle: a bundle is NOT CHECKED, never a
 *      finding (src/core/minified-source.js judges by content, not by name).
 * Each has its FIRES twin: a real unvalidated href, and the same code
 * unminified.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { analyzeJsTaint } = require('../src/core/cfg-taint');
const { splitMinified } = require('../src/core/minified-source');

const hrefTemplate = (value) => [
  'function show(li, id, message) {',
  `  li.insertAdjacentHTML("beforeend", \`<a href="${value}">\${message}</a>\`);`,
  '}',
].join('\n');

describe('cfg-taint: same-page fragment href', () => {
  it('QUIET: href="#${id}" is a fragment', () => {
    assert.deepStrictEqual(analyzeJsTaint(hrefTemplate('#${id}'), '/app/validate.js').findings, []);
  });
  it('FIRES: href="${id}" can carry any scheme', () => {
    const r = analyzeJsTaint(hrefTemplate('${id}'), '/app/validate.js');
    assert.strictEqual(r.status, 'analyzed');
    assert.deepStrictEqual(r.findings.map((f) => f.source), ['unvalidated-href-url']);
  });
  it('FIRES: a `#` that is not the first character is not a fragment', () => {
    assert.strictEqual(analyzeJsTaint(hrefTemplate('${id}#top'), '/app/validate.js').findings.length, 1);
  });
});

describe('cfg-taint: minified bundles are NOT CHECKED', () => {
  const body = hrefTemplate('${id}');
  const minified = body.replace(/\s*\n\s*/g, ' ');
  it('FIRES: the same unvalidated href, as readable source', () => {
    assert.strictEqual(analyzeJsTaint(body, '/app/index.js').findings.length, 1);
  });
  it('NOT CHECKED: the same code squeezed into one line of a bundle', () => {
    const bundle = `${'var a=1;'.repeat(200)}${minified.replace(/ /g, '')}`;
    const r = analyzeJsTaint(bundle, '/app/index.js');
    assert.strictEqual(r.status, 'not_checked_minified');
    assert.deepStrictEqual(r.findings, []);
    assert.match(r.error, /^minified:/);
  });
  it('judged by content, not name: a hand-written file called bundle.min.js is analysed', () => {
    assert.strictEqual(analyzeJsTaint(body, '/app/bundle.min.js').status, 'analyzed');
  });
  it('NOT CHECKED: a bundle that is only long lines, however many', () => {
    const bundle = `/*! banner */\n${`var a=1;${'b=c(d);'.repeat(300)}\n`.repeat(4)}`;
    assert.match(analyzeJsTaint(bundle, '/app/chunk.js').error, /^minified:/);
  });
  it('splitMinified: wrapped source untouched; one dense line is whole-file minified', () => {
    assert.strictEqual(splitMinified('const a = 1;\n'.repeat(400)).reason, null);
    assert.strictEqual(splitMinified('short').reason, null);
    assert.match(splitMinified('a=1;b=2;'.repeat(100)).reason, /one dense line/);
  });
});

// A long DATA or literal line is skipped, never a reason to silence the code beside it
// (review of #10844: each repro below reported 1 finding on main).
describe('cfg-taint: a long data line does not silence real taint', () => {
  const route = "app.get('/x',(req,res)=>{eval(req.query.c)})";
  const fires = (src) => {
    const r = analyzeJsTaint(src, '/app/server.js');
    assert.strictEqual(r.status, 'analyzed');
    assert.deepStrictEqual(r.findings.map((f) => f.sink), ['code-eval']);
    return r;
  };
  it('FIRES: a ~1.2k `const DATA=[...]` first line, then a route that evals request input', () => {
    const r = fires(`const DATA=[${'1,'.repeat(600)}1];\n${route}\n`);
    assert.deepStrictEqual(r.summary.skippedLongLines, []);
    assert.strictEqual(r.findings[0].line, 2);
  });
  it('FIRES: a single 5200-character base64 line beside the route', () => {
    fires(`const B64="${'QUJD'.repeat(1300)}";\n${route}\n`);
  });
  it('FIRES: twenty data lines of 300+ characters average beside the route', () => {
    const data = Array.from({ length: 20 }, (_, i) => `const d${i}="${'z'.repeat(320)}";`).join('\n');
    fires(`${data}\n${route}\n`);
  });
  it('FIRES: a sink with a 1200-character literal on the SAME line (long line is never a silent pass)', () => {
    const r = fires(`eval(req.query.x + "${'a'.repeat(1200)}");\n`);
    assert.deepStrictEqual(r.notChecked, []);
  });
  it('FIRES: a 1100-character string then the sink on one line', () => {
    fires(`var q='${'b'.repeat(1100)}'; eval(req.query.x);\n`);
  });
  it('REPORTED: a long code line that stays long is named file:line as not checked, beside findings on the rest', () => {
    const r = analyzeJsTaint(`${'var a=1;'.repeat(200)}\n${route}\n`, '/app/server.js');
    assert.strictEqual(r.status, 'analyzed');
    assert.deepStrictEqual(r.findings.map((f) => f.line), [2]);
    assert.deepStrictEqual(r.notChecked, ['/app/server.js:1 code line over 1000 characters (minified) was not analysed']);
  });
  it('NOT CHECKED: the same route inside the long line of a real bundle', () => {
    const bundle = `/*! v1 */\n${'var a=1;'.repeat(150)}${route}\n`;
    const r = analyzeJsTaint(bundle, '/app/server.js');
    assert.strictEqual(r.status, 'not_checked_minified');
    assert.deepStrictEqual(r.findings, []);
  });
  it('CONTROL PAIR: lex-aware literal shrinking preserves templates, HTML attrs, apostrophes, href suffix, relative redirect, escapes, and \\ continuations', () => {
    const clean = analyzeJsTaint(`const jobs = [{ p: \`intro\n${'word '.repeat(250)}\` }];\n`, '/app/brief.js');
    assert.strictEqual(clean.status, 'analyzed');
    assert.deepStrictEqual(clean.notChecked, []);
    assert.strictEqual(fires(`const x = \`\n${'word '.repeat(250)}\${eval(req.query.c)}\`;\n`).findings[0].line, 2);
    assert.ok(analyzeJsTaint(`app.get('/h',(req,res)=>{res.send(\`<div title="${'a'.repeat(1100)}\${req.query.q}">hi</div>\`);});`, '/app/h.js').findings.some((f) => f.sink === 'xss'));
    assert.ok(analyzeJsTaint(`app.get('/m',(req,res)=>{res.send(\`${'a'.repeat(500)}<div>${'b'.repeat(600)}\${req.query.q}\`);});`, '/app/m.js').findings.some((f) => f.sink === 'xss'));
    fires(`const msg = \`Don't ${'word '.repeat(250)} \${eval(req.query.c)} isn't\`;\n`);
    assert.deepStrictEqual(analyzeJsTaint(`function show(li,id){li.insertAdjacentHTML("beforeend",\`\n${'word '.repeat(250)}<a href="\${id}">link</a>\`);}`, '/app/v.js').findings.map((f) => [f.sink, f.source]), [['xss', 'unvalidated-href-url']]);
    assert.deepStrictEqual(analyzeJsTaint(`app.get('/r',(req,res)=>{res.redirect(\`/${'a'.repeat(1100)}/\${req.query.u}\`);});`, '/app/r.js').findings, []);
    assert.strictEqual(fires(`const s = "${'a'.repeat(1100)}\\\nmore";\n${route}\n`).findings[0].line, 3);
    assert.strictEqual(fires(`const e = "${'a'.repeat(21)}\\u0041${'b'.repeat(1060)}\\"${'c'.repeat(23)}"; const t = \`${'a'.repeat(22)}$$${'b'.repeat(1060)}{${'c'.repeat(23)}\`;\n${route}\n`).findings[0].line, 2);
    assert.strictEqual(analyzeJsTaint(`const ok = 1;\nconst bad = \`unterminated\n${'word '.repeat(250)}\n`, '/app/broken.js').status, 'parse_error');
  });
});
