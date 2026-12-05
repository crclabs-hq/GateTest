'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { analyzeDesignTemplateInjection, RULE_ID, MAX_SOURCE_BYTES } = require('../src/core/design-template-injection');

describe('GT-F.147: design-data HTML/CSS template injection analyzer', () => {
  it('positive control 1: fires on unescaped <link href> from req.query and searchParams.get', () => {
    const res = analyzeDesignTemplateInjection(
      'function renderFonts(req) {\n  const font = req.query.font;\n  const l1 = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${font}">`;\n  const altFont = new URL(req.url).searchParams.get("font");\n  const l2 = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${altFont}">`;\n  return l1 + l2;\n}',
    );
    assert.deepEqual([res.status, res.checked, res.unparsed, res.findings.length], ['found', true, false, 2]);
    assert.deepEqual([res.findings[0].ruleId, res.findings[0].severity, res.findings[0].standing, res.findings[0].context], [RULE_ID, 'warning', 'advisory', 'html-link-attr']);
    assert.deepEqual(res.findings.map((f) => f.expression), ['font', 'altFont']);
  });
  it('positive control 2: fires on <style> custom properties and font-family from unvalidated design/request input', () => {
    const res = analyzeDesignTemplateInjection('function renderTheme(req, theme) { const { font } = req.query; return `<style>:root { --brand: ${theme.primaryColor}; font-family: ${font}; }</style>`; }');
    assert.equal(res.status, 'found');
    assert.deepEqual(res.findings.map((f) => f.expression), ['theme.primaryColor', 'font']);
    assert.ok(res.findings.every((f) => f.context === 'html-style-block'));
  });
  it('positive control 3: fires on inline style="background: url(...)" with req.body.bgUrl', () => {
    const res = analyzeDesignTemplateInjection('function heroCard(req) { return `<div style="background: url(${req.body.bgUrl})"></div>`; }');
    assert.deepEqual([res.status, res.findings.length, res.findings[0].context, res.findings[0].expression], ['found', 1, 'html-inline-style', 'req.body.bgUrl']);
  });
  it('positive control 4: fires on <meta>, <script>, standalone CSS @import, TypeScript, and denylist-only guard', () => {
    const src = 'export function renderDoc(req: { query: { font: string; desc: string } }, theme: { url: string; token: string }): string {\n  const font = req.query.font;\n  if (BLOCKED_FONTS.has(font)) return "";\n  return `<meta name="description" content="${req.query.desc}">` + `<script>window.__T = "${theme.token}";</script>` + `@import url("${theme.url}");\\nbody { font-family: ${font}; }`;\n}';
    const res = analyzeDesignTemplateInjection(src, { filePath: 'src/doc.ts' });
    assert.equal(res.status, 'found');
    assert.deepEqual(res.findings.map((f) => f.context), ['html-meta-attr', 'html-script-block', 'css-import', 'css-declaration']);
  });
  it('quiet control 1: stays quiet on encodeURIComponent(safeFont) inside <link href>', () => {
    const res = analyzeDesignTemplateInjection('function f(req) { const s = req.query.font; return `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${encodeURIComponent(s)}">`; }');
    assert.deepEqual([res.status, res.checked, res.findings.length], ['clean', true, 0]);
  });
  it('quiet control 2: stays quiet after ALLOWED_FONTS.has/includes early return, fallback, or ternary guard', () => {
    const src = 'function f(req) { const font = req.query.font; if (!ALLOWED_FONTS.has(font)) return 400; let alt = req.query.alt; if (!ALLOWED_FONTS.includes(alt)) { alt = "Inter"; } const p = ALLOWED_FONTS.has(req.query.h) ? req.query.h : "Inter"; return `<style>body { font-family: ${font}; --a: ${alt}; --p: ${p}; }</style>`; }';
    const res = analyzeDesignTemplateInjection(src);
    assert.deepEqual([res.status, res.findings.length], ['clean', 0]);
  });
  it('quiet control 3: stays quiet on numeric coercion, escapeHtml, escapeCss, CSS.escape, and static literals', () => {
    const src = 'const BRAND = "#0f172a"; function f(req, size, val) { const px = parseInt(req.query.px, 10); return `<style>:root { --b: ${BRAND}; } body { font-size: ${Number(size)}px; line-height: ${px}px; font-family: ${CSS.escape(req.query.font)}; color: ${escapeCss(req.query.color)}; }</style>` + `<meta name="t" content="${escapeHtml(val)}">` + `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${sanitizeUrl(req.query.f)}">`; }';
    const res = analyzeDesignTemplateInjection(src);
    assert.deepEqual([res.status, res.findings.length], ['clean', 0]);
  });
  it('quiet control 4: stays quiet on non-HTML/non-CSS template strings (logs, SQL, JSON, markdown)', () => {
    const src = 'function f(req) { return [`User ${req.query.n}`, `SELECT * FROM t WHERE font = ${req.query.font}`, `{"color": "${req.body.color}"}`, `# Hi ${req.params.u}\\nTheme: ${req.query.t}`]; }';
    const res = analyzeDesignTemplateInjection(src);
    assert.deepEqual([res.status, res.findings.length], ['clean', 0]);
  });
  it('honesty control: unparseable JS and non-string input return status not_checked and unparsed true', () => {
    const broken = analyzeDesignTemplateInjection('function broken( { const x = `<style>${font`;');
    assert.deepEqual([broken.status, broken.checked, broken.unparsed, broken.reason, broken.findings.length], ['not_checked', false, true, 'parse_error', 0]);
    const nonStr = analyzeDesignTemplateInjection(null);
    assert.deepEqual([nonStr.status, nonStr.unparsed, nonStr.reason], ['not_checked', true, 'invalid_source']);
  });
  it('audit fix 1: walkIf merges conditional taint from cons/alt and preserves += taint, while respecting exiting/local branches', () => {
    const pos = analyzeDesignTemplateInjection('function f(req, cond) { let font = "Inter"; if (req.query.font) { font = req.query.font; } let alt = "Inter"; if (cond) { alt = "Roboto"; } else { alt = req.query.alt; } let app = req.query.b; app += " sans"; return `<style>body { font-family: ${font}; --a: ${alt}; --p: ${app}; }</style>`; }');
    assert.equal(pos.status, 'found');
    assert.deepEqual(pos.findings.map((f) => f.expression), ['font', 'alt', 'app']);
    const quiet = analyzeDesignTemplateInjection('function f(req, cond) { let font = "Inter"; if (cond) { const font = req.query.font; console.log(font); } let color = "#0f172a"; if (cond) { color = req.query.color; return ""; } return `<style>body { font-family: ${font}; color: ${color}; }</style>`; }');
    assert.deepEqual([quiet.status, quiet.findings.length], ['clean', 0]);
  });
  it('audit fix 2: walkNode dispatches IfStatement in else-if, switch cases, and braceless if/loops', () => {
    const pos = analyzeDesignTemplateInjection('function f(req, mode, a, b) { let f1 = "I", f2 = "I", f3 = "I", f4 = "I"; if (a) { f1 = "R"; } else if (b) { f1 = req.query.f1; } switch (mode) { case 1: if (req.query.f2) f2 = req.query.f2; break; } if (a) if (b) f3 = req.query.f3; for (let i = 0; i < 1; i++) if (req.query.f4) f4 = req.query.f4; return `<style>body { --a: ${f1}; --b: ${f2}; --c: ${f3}; --d: ${f4}; }</style>`; }');
    assert.equal(pos.status, 'found');
    assert.deepEqual(pos.findings.map((f) => f.expression), ['f1', 'f2', 'f3', 'f4']);
    const quiet = analyzeDesignTemplateInjection('function f(req, mode) { let font = req.query.font; if (font === "Inter") {} else if (font === "Roboto") {} else { font = "Arial"; } switch (mode) { case "ok": if (!ALLOWED.has(req.query.c)) return ""; return `<style>body { color: ${req.query.c}; font-family: ${font}; }</style>`; } return `<style>body { font-family: ${font}; }</style>`; }');
    assert.deepEqual([quiet.status, quiet.findings.length], ['clean', 0]);
  });
  it('audit fix 3: static object/array literals stay quiet and REQ_ROOTS separates req.method/ctx.status from tainted req props', () => {
    const quiet = analyzeDesignTemplateInjection('const theme = { primaryColor: "#0f172a", fonts: ["Inter"] }; function h(req, ctx) { const { method } = req; return `<style>:root { --b: ${theme.primaryColor}; font-family: ${theme.fonts[0]}; content: "${req.method}-${method}-${ctx.status}-${ctx.request.method}"; }</style>`; }');
    assert.deepEqual([quiet.status, quiet.findings.length], ['clean', 0]);
    const pos = analyzeDesignTemplateInjection('function h(req, ctx) { const theme = { primaryColor: "#0f172a", bad: req.query.bad }; const { query } = req; return `<style>body { --a: ${req.query.f}; --b: ${req.body.c}; --c: ${req.params.p}; --d: ${req.headers["x-f"]}; --e: ${ctx.request.body.bg}; --f: ${theme.bad}; --g: ${query.q}; }</style>`; }');
    assert.equal(pos.status, 'found');
    assert.deepEqual(pos.findings.map((f) => f.expression), ['req.query.f', 'req.body.c', 'req.params.p', 'req.headers["x-f"]', 'ctx.request.body.bg', 'theme.bad', 'query.q']);
  });
  it('audit fix 4: multi-target || guard only marks specifically reassigned target safe, unless branch unambiguously exits', () => {
    const partial = analyzeDesignTemplateInjection('function f(req) { let font = req.query.font, color = req.query.color; if (!A.has(font) || !B.has(color)) { font = "Inter"; } return `<style>body { font-family: ${font}; color: ${color}; }</style>`; }');
    assert.equal(partial.status, 'found');
    assert.deepEqual(partial.findings.map((f) => f.expression), ['color']);
    const full = analyzeDesignTemplateInjection('function f(req) { let f1 = req.query.f1, c1 = req.query.c1; if (!A.has(f1) || !B.has(c1)) return 400; let f2 = req.query.f2, c2 = req.query.c2; if (!A.has(f2) || !B.has(c2)) { f2 = "Inter"; c2 = "#000"; } let f3 = req.query.f3, c3 = req.query.c3; if (!A.has(f3) || !B.has(c3)) throw new Error("x"); return `<style>body { font-family: ${f1}; color: ${c1}; --f2: ${f2}; --c2: ${c2}; --f3: ${f3}; --c3: ${c3}; }</style>`; }');
    assert.deepEqual([full.status, full.findings.length], ['clean', 0]);
  });
  it('audit fix 5: encodeURI removed and sanitizers are context-aware', () => {
    const pos = analyzeDesignTemplateInjection('function f(req, theme) { const h = escapeHtml(req.query.f); return `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${encodeURI(req.query.f)}">` + `<style>body { font-family: ${escapeHtml(req.query.f)}; color: ${h}; --j: ${JSON.stringify(theme.f)}; --u: ${encodeURIComponent(req.query.u)}; }</style>` + `<script>const x = ${escapeHtml(req.query.x)}; const y = ${h}; const z = ${escapeCss(req.query.z)};</script>` + `<div style="color: ${escapeHtml(req.query.c)}"></div>` + `.hero { font-family: ${escapeHtml(req.query.f)}; }`; }');
    assert.deepEqual([pos.status, pos.findings.length], ['found', 10]);
    const quiet = analyzeDesignTemplateInjection('function f(req, theme) { const h = escapeHtml(req.query.d); return `<meta name="d" content="${h}">` + `<script>window.__T = ${JSON.stringify(theme.t)}; window.__S = ${JSON.stringify(theme.t).replace(/</g, "\\\\u003c")};</script>` + `<style>body { font-family: ${escapeCss(req.query.f)}; color: ${CSS.escape(req.query.c)}; }</style>`; }');
    assert.deepEqual([quiet.status, quiet.findings.length], ['clean', 0]);
  });
  it('audit fix 6: token-boundary tag detection and tightened css-declaration context', () => {
    const quiet = analyzeDesignTemplateInjection('function f(req) { return [`<styled-card>${req.query.n}</styled-card>`, `<style-card>${req.query.n}</style-card>`, `<script-runner arg="${req.query.x}">${req.query.y}</script-runner>`, `<link-button href="${req.query.u}">go</link-button>`, `{ color: ${req.query.c} }`, `const o = { color: ${req.query.c}, content: "${req.query.d}" }`, `query { theme(color: ${req.query.c}) { id } }`, `query { item { color: ${req.query.c} } }`, `Theme { color: ${req.query.c} }`, `config: { color: ${req.query.c} }`]; }');
    assert.deepEqual([quiet.status, quiet.findings.length], ['clean', 0]);
    const pos = analyzeDesignTemplateInjection('function f(req) { return [`<style type="text/css">body { color: ${req.query.c1}; }</style>`, `<script type="module">const v = ${req.query.c2};</script>`, `.card { color: ${req.query.c3}; }`, `:root { --brand: ${req.query.c4}; }`, `@media (min-width: 768px) { body { font-family: ${req.query.c5}; } }`]; }');
    assert.equal(pos.status, 'found');
    assert.deepEqual(pos.findings.map((f) => f.context), ['html-style-block', 'html-script-block', 'css-declaration', 'css-declaration', 'css-declaration']);
  });
  it('audit fix 7: static array/object callbacks stay quiet while tainted callbacks and default param expressions fire', () => {
    const quiet = analyzeDesignTemplateInjection('const PALETTE = ["#0f172a", "#1e293b"]; const TOKENS = { primary: "#0f172a" }; const s1 = `<style>${PALETTE.map((hex, i) => `.c-${i} { color: ${hex}; }`).join("\\n")}</style>`; const s2 = Object.entries(TOKENS).map(([k, v]) => `.t { --${k}: ${v}; }`); let s3 = ""; for (const hex of PALETTE) { s3 += `.p { color: ${hex}; }`; }');
    assert.deepEqual([quiet.status, quiet.findings.length], ['clean', 0]);
    const pos = analyzeDesignTemplateInjection('function f(req, html = `<style>body { color: ${req.query.defColor}; }</style>`) { const items = req.body.colors.map((hex) => `.c { color: ${hex}; }`); const nested = ({ css = `<style>h1 { font-family: ${req.query.defFont}; }</style>` } = {}) => css; app.get("/t", (req, res) => `<style>body { background: ${req.query.bg}; }</style>`); return html + items.join("") + nested(); }');
    assert.equal(pos.status, 'found');
    assert.deepEqual(pos.findings.map((f) => f.expression), ['req.query.defColor', 'hex', 'req.query.defFont', 'req.query.bg']);
  });
  it('audit fix 8: null options does not crash, parseIndex failure returns not_checked immediately, and >1MB source is capped', () => {
    const nullOpts = analyzeDesignTemplateInjection('const x = 1;', null);
    assert.deepEqual([nullOpts.status, nullOpts.checked, nullOpts.unparsed], ['clean', true, false]);
    let calls = 0;
    const idxRes = analyzeDesignTemplateInjection('const s = `<style>body { color: ${req.query.c}; }</style>`;', { filePath: 'src/theme.js', parseIndex: { parse() { calls += 1; return { ok: false, reason: 'file_too_large' }; } } });
    assert.deepEqual([calls, idxRes.status, idxRes.checked, idxRes.unparsed, idxRes.reason, idxRes.findings.length], [1, 'not_checked', false, true, 'file_too_large', 0]);
    const capRes = analyzeDesignTemplateInjection(`const s = "${'a'.repeat(MAX_SOURCE_BYTES + 16)}";`);
    assert.deepEqual([capRes.status, capRes.checked, capRes.unparsed, capRes.reason, capRes.findings.length], ['not_checked', false, true, 'file_too_large', 0]);
  });
});
