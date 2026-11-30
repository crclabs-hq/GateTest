'use strict';

/**
 * JSX inside plain .js (CRA, Next.js pages, Vite) must be readable, a file that
 * still cannot be parsed must read NOT CHECKED, and the server-side
 * `<a href>` XSS prover must judge the href VALUE, not the whole template.
 * Each quiet case has its FIRES twin (control pair).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { neutralizeJsx } = require('../src/core/jsx-neutralize');
const { parseFileToEstree } = require('../src/core/ai-app-ast');
const { analyzeAiAppFiles } = require('../src/core/ai-app-invariants');
const { analyzeJsTaint } = require('../src/core/cfg-taint');

const JSX_PAGE = [
  "import Head from 'next/head';",
  'export default function Home({ siteTitle }) {',
  '  return (',
  '    <Layout home>',
  "      <Head><title>{siteTitle}</title></Head>",
  "      <p className=\"x\">Don't panic {1 > 0 ? 'a' : 'b'}</p>",
  '      <>{`t ${siteTitle}`}</>',
  '    </Layout>',
  '  );',
  '}',
].join('\n');

describe('jsx in .js: parsing', () => {
  it('reads JSX in .js, .mjs and .cjs', () => {
    for (const ext of ['js', 'mjs', 'cjs']) {
      const r = parseFileToEstree(`pages/index.${ext}`, JSX_PAGE);
      assert.equal(r.ok, true, `${ext}: ${r.reason}`);
    }
  });

  it('keeps expression lines (a finding points at the right line)', () => {
    const r = parseFileToEstree('pages/index.js', JSX_PAGE);
    const lines = [];
    (function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'Identifier' && n.name === 'siteTitle' && n.loc) lines.push(n.loc.start.line);
      for (const k of Object.keys(n)) if (k !== 'loc') walk(n[k]);
    }(r.ast));
    assert.ok(lines.includes(5) && lines.includes(7), `lines ${lines}`);
  });

  it('control: a file that still does not parse is NOT CHECKED, never PASSED', () => {
    const res = analyzeAiAppFiles([{ relPath: 'pages/broken.js', content: 'export default function ( { return <div>' }]);
    assert.equal(res.summary.verdict, 'NOT CHECKED');
    assert.equal(res.notChecked.length, 1);
  });

  it('control: JSX-in-.js does not hide a real unauthenticated mutating route', () => {
    const src = [
      "const app = require('express')();",
      "const view = <b>{1}</b>;",
      "app.post('/x', async (req, res) => { await prisma.user.create({ data: req.body }); res.send('ok'); });",
    ].join('\n');
    const res = analyzeAiAppFiles([{ relPath: 'server.js', content: src }]);
    assert.equal(res.notChecked.length, 0);
    assert.ok(res.findings.some((f) => f.ruleId === 'ai-app:missing-api-auth'), JSON.stringify(res.findings));
  });

  it('neutralizeJsx leaves non-JSX comparisons and generics alone', () => {
    const src = 'const a = b < c; const t = x<number>(y); if (a<b && c>d) {}';
    assert.equal(neutralizeJsx(src), src);
  });
});

describe('cfg-taint: server <a href> XSS judges the href value', () => {
  const taint = (code) => analyzeJsTaint(code, '/app/mail.js').findings.filter((f) => f.sink === 'xss');

  it('QUIET: href is a SCREAMING_CASE constant or a call of constants', () => {
    assert.deepEqual(taint('function f(items) { return `<a href="${SITE_URL}/x">a</a> ${escapeHtml(items)}`; }'), []);
    assert.deepEqual(taint("function f() { return `<a href=\"${withRef(SITE_URL, 'pr')}\">a</a>`; }"), []);
  });

  it('FIRES: href is a parameter, with or without escapeHtml', () => {
    assert.equal(taint('function f(u) { return `<a href="${u}">a</a>`; }').length, 1);
    assert.equal(taint('function f(u) { return `<a href="${escapeHtml(u)}">a</a>`; }').length, 1);
    assert.equal(taint('function f(u) { return "<a href=\\"" + u + "\\">a</a>"; }').length, 1);
  });

  it('FIRES: a constant elsewhere in the template does not excuse a dynamic href', () => {
    assert.equal(taint('function f(u) { return `${SITE_URL} <a href="${u}">a</a>`; }').length, 1);
  });

  it('FIRES and QUIET: JSX-bearing .js is analysed by the taint prover too', () => {
    const jsx = (v) => `function F(u) { const m = <b>{1}</b>; return \`<a href="${v}">a</a>\`; }`;
    assert.equal(taint(jsx('${u}')).length, 1);
    assert.deepEqual(taint(jsx('${SITE_URL}')), []);
  });
});
