'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { analyzeDesignTemplateInjection: run, RULE_ID, MAX_SOURCE_BYTES } = require('../src/core/design-template-injection');
const clean = (s, o) => { const r = run(s, o); assert.deepEqual([r.status, r.findings.length], ['clean', 0]); };
const foundExprs = (s, exp, o) => { const r = run(s, o); assert.equal(r.status, 'found'); assert.deepEqual(r.findings.map((f) => f.expression), exp); return r; };

describe('GT-F.147: design-data HTML/CSS template injection analyzer', () => {
  it('positive controls 1-4: <link>, <style>, inline style, <meta>, <script>, @import, TS, denylist', () => {
    const r1 = foundExprs('function renderFonts(req) {\n  const font = req.query.font;\n  const l1 = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${font}">`;\n  const altFont = new URL(req.url).searchParams.get("font");\n  return l1 + `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${altFont}">`;\n}', ['font', 'altFont']);
    assert.deepEqual([r1.checked, r1.unparsed, r1.findings[0].ruleId, r1.findings[0].severity, r1.findings[0].standing, r1.findings[0].context], [true, false, RULE_ID, 'warning', 'advisory', 'html-link-attr']);
    const r2 = foundExprs('function renderTheme(req, theme) { const { font } = req.query; return `<style>:root { --brand: ${theme.primaryColor}; font-family: ${font}; }</style>`; }', ['theme.primaryColor', 'font']);
    assert.ok(r2.findings.every((f) => f.context === 'html-style-block'));
    const r3 = foundExprs('function heroCard(req) { return `<div style="background: url(${req.body.bgUrl})"></div>`; }', ['req.body.bgUrl']);
    assert.equal(r3.findings[0].context, 'html-inline-style');
    const r4 = run('export function renderDoc(req: { query: { font: string; desc: string } }, theme: { url: string; token: string }): string {\n  const font = req.query.font;\n  if (BLOCKED_FONTS.has(font)) return "";\n  return `<meta name="description" content="${req.query.desc}">` + `<script>window.__T = "${theme.token}";</script>` + `@import url("${theme.url}");\\nbody { font-family: ${font}; }`;\n}', { filePath: 'src/doc.ts' });
    assert.deepEqual([r4.status, r4.findings.map((f) => f.context)], ['found', ['html-meta-attr', 'html-script-block', 'css-import', 'css-declaration']]);
  });
  it('quiet controls 1-4: encodeURIComponent, allowlist guards, coercions/sanitizers, non-HTML/CSS templates', () => {
    clean('function f(req) { const s = req.query.font; return `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${encodeURIComponent(s)}">`; }');
    clean('function f(req) { const font = req.query.font; if (!ALLOWED_FONTS.has(font)) return 400; let alt = req.query.alt; if (!ALLOWED_FONTS.includes(alt)) { alt = "Inter"; } const p = ALLOWED_FONTS.has(req.query.h) ? req.query.h : "Inter"; return `<style>body { font-family: ${font}; --a: ${alt}; --p: ${p}; }</style>`; }');
    clean('const BRAND = "#0f172a"; function f(req, size, val) { const px = parseInt(req.query.px, 10); return `<style>:root { --b: ${BRAND}; } body { font-size: ${Number(size)}px; line-height: ${px}px; font-family: ${CSS.escape(req.query.font)}; color: ${escapeCss(req.query.color)}; }</style>` + `<meta name="t" content="${escapeHtml(val)}">` + `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${sanitizeUrl(req.query.f)}">`; }');
    clean('function f(req) { return [`User ${req.query.n}`, `SELECT * FROM t WHERE font = ${req.query.font}`, `{"color": "${req.body.color}"}`, `# Hi ${req.params.u}\\nTheme: ${req.query.t}`]; }');
  });
  it('honesty control: unparseable JS, non-string, null options, parseIndex failure, >1MB cap', () => {
    const broken = run('function broken( { const x = `<style>${font`;');
    assert.deepEqual([broken.status, broken.checked, broken.unparsed, broken.reason, broken.findings.length], ['not_checked', false, true, 'parse_error', 0]);
    const nonStr = run(null);
    assert.deepEqual([nonStr.status, nonStr.unparsed, nonStr.reason], ['not_checked', true, 'invalid_source']);
    const nullOpts = run('const x = 1;', null);
    assert.deepEqual([nullOpts.status, nullOpts.checked, nullOpts.unparsed], ['clean', true, false]);
    let calls = 0;
    const idxRes = run('const s = `<style>body { color: ${req.query.c}; }</style>`;', { filePath: 'src/theme.js', parseIndex: { parse() { calls += 1; return { ok: false, reason: 'file_too_large' }; } } });
    assert.deepEqual([calls, idxRes.status, idxRes.checked, idxRes.unparsed, idxRes.reason, idxRes.findings.length], [1, 'not_checked', false, true, 'file_too_large', 0]);
    const capRes = run(`const s = "${'a'.repeat(MAX_SOURCE_BYTES + 16)}";`);
    assert.deepEqual([capRes.status, capRes.checked, capRes.unparsed, capRes.reason, capRes.findings.length], ['not_checked', false, true, 'file_too_large', 0]);
  });
  it('R1 fixes 1-4: walkIf merges, else-if/switch/braceless dispatch, static objs/REQ_ROOTS, multi-target || guard', () => {
    foundExprs('function f(req, cond) { let font = "Inter"; if (req.query.font) { font = req.query.font; } let alt = "Inter"; if (cond) { alt = "Roboto"; } else { alt = req.query.alt; } let app = req.query.b; app += " sans"; return `<style>body { font-family: ${font}; --a: ${alt}; --p: ${app}; }</style>`; }', ['font', 'alt', 'app']);
    clean('function f(req, cond) { let font = "Inter"; if (cond) { const font = req.query.font; console.log(font); } let color = "#0f172a"; if (cond) { color = req.query.color; return ""; } return `<style>body { font-family: ${font}; color: ${color}; }</style>`; }');
    foundExprs('function f(req, mode, a, b) { let f1 = "I", f2 = "I", f3 = "I", f4 = "I"; if (a) { f1 = "R"; } else if (b) { f1 = req.query.f1; } switch (mode) { case 1: if (req.query.f2) f2 = req.query.f2; break; } if (a) if (b) f3 = req.query.f3; for (let i = 0; i < 1; i++) if (req.query.f4) f4 = req.query.f4; return `<style>body { --a: ${f1}; --b: ${f2}; --c: ${f3}; --d: ${f4}; }</style>`; }', ['f1', 'f2', 'f3', 'f4']);
    clean('function f(req, mode) { let font = req.query.font; if (font === "Inter") {} else if (font === "Roboto") {} else { font = "Arial"; } switch (mode) { case "ok": if (!ALLOWED.has(req.query.c)) return ""; return `<style>body { color: ${req.query.c}; font-family: ${font}; }</style>`; } return `<style>body { font-family: ${font}; }</style>`; }');
    clean('const theme = { primaryColor: "#0f172a", fonts: ["Inter"] }; function h(req, ctx) { const { method } = req; return `<style>:root { --b: ${theme.primaryColor}; font-family: ${theme.fonts[0]}; content: "${req.method}-${method}-${ctx.status}-${ctx.request.method}"; }</style>`; }');
    foundExprs('function h(req, ctx) { const theme = { primaryColor: "#0f172a", bad: req.query.bad }; const { query } = req; return `<style>body { --a: ${req.query.f}; --b: ${req.body.c}; --c: ${req.params.p}; --d: ${req.headers["x-f"]}; --e: ${ctx.request.body.bg}; --f: ${theme.bad}; --g: ${query.q}; }</style>`; }', ['req.query.f', 'req.body.c', 'req.params.p', 'req.headers["x-f"]', 'ctx.request.body.bg', 'theme.bad', 'query.q']);
    foundExprs('function f(req) { let font = req.query.font, color = req.query.color; if (!A.has(font) || !B.has(color)) { font = "Inter"; } return `<style>body { font-family: ${font}; color: ${color}; }</style>`; }', ['color']);
    clean('function f(req) { let f1 = req.query.f1, c1 = req.query.c1; if (!A.has(f1) || !B.has(c1)) return 400; let f2 = req.query.f2, c2 = req.query.c2; if (!A.has(f2) || !B.has(c2)) { f2 = "Inter"; c2 = "#000"; } let f3 = req.query.f3, c3 = req.query.c3; if (!A.has(f3) || !B.has(c3)) throw new Error("x"); return `<style>body { font-family: ${f1}; color: ${c1}; --f2: ${f2}; --c2: ${c2}; --f3: ${f3}; --c3: ${c3}; }</style>`; }');
  });
  it('R1 fixes 5-7: context-aware sanitizers, tag boundaries, css-declaration precision, safe callbacks', () => {
    const r5 = run('function f(req, theme) { const h = escapeHtml(req.query.f); return `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${encodeURI(req.query.f)}">` + `<style>body { font-family: ${escapeHtml(req.query.f)}; color: ${h}; --j: ${JSON.stringify(theme.f)}; --u: ${encodeURIComponent(req.query.u)}; }</style>` + `<script>const x = ${escapeHtml(req.query.x)}; const y = ${h}; const z = ${escapeCss(req.query.z)};</script>` + `<div style="color: ${escapeHtml(req.query.c)}"></div>` + `.hero { font-family: ${escapeHtml(req.query.f)}; }`; }');
    assert.deepEqual([r5.status, r5.findings.length], ['found', 10]);
    clean('function f(req, theme) { const h = escapeHtml(req.query.d); return `<meta name="d" content="${h}">` + `<script>window.__S = ${JSON.stringify(theme.t).replace(/</g, "\\\\u003c")}; window.__A = ${JSON.stringify(theme.t).replaceAll("<", "\\\\u003c")}; window.__J = ${serializeJavascript(theme.t)}; window.__E = ${escapeJs(theme.t)};</script>` + `<style>body { font-family: ${escapeCss(req.query.f)}; color: ${CSS.escape(req.query.c)}; }</style>`; }');
    clean('function f(req) { return [`<styled-card>${req.query.n}</styled-card>`, `<style-card>${req.query.n}</style-card>`, `<script-runner arg="${req.query.x}">${req.query.y}</script-runner>`, `<link-button href="${req.query.u}">go</link-button>`, `{ color: ${req.query.c} }`, `const o = { color: ${req.query.c}, content: "${req.query.d}" }`, `query { theme(color: ${req.query.c}) { id } }`, `query { item { color: ${req.query.c} } }`, `Theme { color: ${req.query.c} }`, `config: { color: ${req.query.c} }`]; }');
    const r6 = run('function f(req) { return [`<style type="text/css">body { color: ${req.query.c1}; }</style>`, `<script type="module">const v = ${req.query.c2};</script>`, `.card { color: ${req.query.c3}; }`, `:root { --brand: ${req.query.c4}; }`, `@media (min-width: 768px) { body { font-family: ${req.query.c5}; } }`]; }');
    assert.deepEqual([r6.status, r6.findings.map((f) => f.context)], ['found', ['html-style-block', 'html-script-block', 'css-declaration', 'css-declaration', 'css-declaration']]);
    clean('const PALETTE = ["#0f172a", "#1e293b"]; const TOKENS = { primary: "#0f172a" }; const s1 = `<style>${PALETTE.map((hex, i) => `.c-${i} { color: ${hex}; }`).join("\\n")}</style>`; const s2 = Object.entries(TOKENS).map(([k, v]) => `.t { --${k}: ${v}; }`); let s3 = ""; for (const hex of PALETTE) { s3 += `.p { color: ${hex}; }`; }');
    foundExprs('function f(req, html = `<style>body { color: ${req.query.defColor}; }</style>`) { const items = req.body.colors.map((hex) => `.c { color: ${hex}; }`); const nested = ({ css = `<style>h1 { font-family: ${req.query.defFont}; }</style>` } = {}) => css; app.get("/t", (req, res) => `<style>body { background: ${req.query.bg}; }</style>`); return html + items.join("") + nested(); }', ['req.query.defColor', 'hex', 'req.query.defFont', 'req.query.bg']);
  });
  it('R2 fix 1: loop/try/block scope isolation preserves outer taint while keeping finalizer and local blocks accurate', () => {
    foundExprs('function f(req, n, c) { let f1 = req.query.a, f2 = req.query.b, f3 = req.query.c, f4 = req.query.d, f5 = req.query.e, f6 = req.query.f, f7 = req.query.g, f8 = "Inter"; for (let i = 0; i < n; i++) { f1 = "Inter"; if (!A.has(f2)) break; } while (c) { if (!A.has(f3)) continue; f3 = "Inter"; } do { if (c) break; f4 = "Inter"; } while (c); try { if (!A.has(f5)) throw 1; f6 = "Inter"; } catch (e) {} { const f7 = "Inter"; } if (c) { f8 = req.query.h; { const f8 = "Roboto"; } } return `<style>body { --a: ${f1}; --b: ${f2}; --c: ${f3}; --d: ${f4}; --e: ${f5}; --f: ${f6}; --g: ${f7}; --h: ${f8}; }</style>`; }', ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8']);
    clean('function f(req, n) { let out = "", font = req.query.f; for (let i = 0; i < n; i++) { if (!A.has(font)) break; out += `<style>body { font-family: ${font}; }</style>`; } try { if (!A.has(font)) throw 1; out += `<style>body { color: ${font}; }</style>`; } catch (e) {} finally { font = "Inter"; } { const loc = "Inter"; out += `<style>body { font-family: ${loc}; }</style>`; } return out + `<style>body { font-family: ${font}; }</style>`; }');
  });
  it('R2 fix 2: extractGuard intersects targets across compound logical guards', () => {
    foundExprs('function f(req) { const font = req.query.f, color = req.query.c; if ((A.has(font) && B.has(color)) || A.has(font)) return `<style>body { font-family: ${font}; color: ${color}; }</style>`; }', ['color']);
    foundExprs('function f(req) { const font = req.query.f, color = req.query.c; if ((B.has(color) && A.has(font)) || A.has(font)) return `<style>body { font-family: ${font}; color: ${color}; }</style>`; }', ['color']);
    clean('function f(req) { const font = req.query.f, color = req.query.c; if ((A.has(font) && B.has(color)) || (B.has(color) && A.has(font))) return `<style>body { font-family: ${font}; color: ${color}; }</style>`; }');
  });
  it('R2 fix 3: raw JSON.stringify and incomplete replacements fire in <script>; < escaping is quiet only in <script>', () => {
    const r = run('function f(theme) { return `<script>a=${JSON.stringify(theme.t)}; b=${JSON.stringify(theme.t).replace("<", "\\\\u003c")}; c=${JSON.stringify(theme.t).replace(/</, "\\\\u003c")}; d=${JSON.stringify(theme.t).replace(/>/g, "\\\\u003e")};</script>` + `<style>body { content: ${JSON.stringify(theme.t).replace(/</g, "\\\\u003c")}; }</style>`; }');
    assert.deepEqual([r.status, r.findings.length], ['found', 5]);
    clean('function f(theme) { const j = JSON.stringify(theme.t).replace(/</g, "\\\\u003c"); return `<script>window.__A = ${j}; window.__B = ${JSON.stringify(theme.t).replaceAll("<", "\\\\u003c")};</script>`; }');
  });
  it('R2 fix 4: inspectTemplate preserves __EXPR__ placeholders for dynamic CSS custom props and selectors', () => {
    const r = foundExprs('function f(req, name, sel) { return [`.t { --${name}: ${req.query.v1}; }`, `${sel} { color: ${req.query.v2}; }`]; }', ['req.query.v1', 'req.query.v2']);
    assert.deepEqual(r.findings.map((f) => f.context), ['css-declaration', 'css-declaration']);
    clean('function f() { const name = "brand", sel = ".card", val = "#0f172a"; return [`.t { --${name}: ${val}; }`, `${sel} { color: ${val}; }`]; }');
  });
  it('R2 fix 5: bindPattern and walkFunction taint bindings with tainted AssignmentPattern.right defaults', () => {
    foundExprs('function f(req) { const S = { a: "Inter", b: "#000" }, L = ["Inter"]; const { a = req.query.a, b = "#111" } = S; const { n: { nested = "Inter" } = req.query } = S; const [arrF = req.query.arr] = L; const mapped = Object.entries(S).map(([k, v = req.query.v]) => `.t { --${k}: ${v}; }`); return `<style>body { --a: ${a}; --b: ${b}; --n: ${nested}; --r: ${arrF}; }</style>` + mapped.join(""); }', ['v', 'a', 'nested', 'arrF']);
    clean('function f() { const S = { a: "Inter", b: "#000" }, L = ["Inter"]; const { a = "Roboto", b = "#111" } = S; const { n: { nested = "Inter" } = { nested: "Arial" } } = S; const [arrF = "Inter"] = L; const mapped = Object.entries(S).map(([k, v = "#000"]) => `.t { --${k}: ${v}; }`); return `<style>body { --a: ${a}; --b: ${b}; --n: ${nested}; --r: ${arrF}; }</style>` + mapped.join(""); }');
  });
  it('R2 fix 6: partially-tainted ObjectExpression marks container tainted for obj[k]/{...obj} while keeping obj.good quiet', () => {
    foundExprs('function f(req, k) { const obj = { good: "#0f172a", bad: req.query.bad }; const copy = { ...obj }; const { good } = obj; return `<style>body { --g1: ${obj.good}; --g2: ${good}; --d: ${obj[k]}; --b: ${obj.bad}; --s: ${copy.bad}; }</style>`; }', ['obj[k]', 'obj.bad', 'copy.bad']);
    clean('function f(req) { const obj = { good: "#0f172a", bad: req.query.bad }; const { good } = obj; return `<style>body { --g1: ${obj.good}; --g2: ${good}; }</style>`; }');
  });
  it('R3 fixes 1-2: spread/dynamic key invalidates earlier safe props; computed ObjectExpression keys propagate taint', () => {
    foundExprs('function f(req, k) { const t1 = { font: "Inter", ...req.body }; const t2 = { font: "Inter", [k]: req.query.font }; const { font: f1 } = t1; return `<style>body { --a: ${t1.font}; --b: ${t2.font}; --c: ${f1}; }</style>`; }', ['t1.font', 't2.font', 'f1']);
    clean('function f(req, k) { const s = { color: "#000" }; const t1 = { font: "Inter", ...s }; const t2 = { ...req.body, font: "Inter" }; const t3 = { font: "Inter", [k]: "Roboto" }; return `<style>body { --a: ${t1.font}; --b: ${t1.color}; --c: ${t2.font}; --d: ${t3.font}; }</style>`; }');
    foundExprs('function f(req, x) { const m = { [req.query.k]: "Inter" }; return `<script>a=${JSON.stringify({ [req.query.k]: "Inter" })}; b=${JSON.stringify(m)};</script>` + `<style>body { color: ${({ [req.query.k]: "#000" })[x]}; }</style>`; }', ['JSON.stringify({ [req.query.k]: "Inter" })', 'JSON.stringify(m)', '({ [req.query.k]: "#000" })[x]']);
    clean('function f(req) { const sk = "font"; return `<script>a=${JSON.stringify({ [sk]: "Inter" })}; b=${JSON.stringify({ [req.query.k]: "Inter" }).replace(/</g, "\\\\u003c")};</script>`; }');
  });
  it('R3 fixes 3-5: <script> replace bypasses, CSS url(https:/data:) declarations, and ?? non-guard rejection', () => {
    const r3 = run('function f(t) { return `<script>a=${JSON.stringify(t).replace(/</g, "$&")}; b=${JSON.stringify(t).replace(/</g, "\\\\$&")}; c=${JSON.stringify(t).replaceAll("<", "$&")}; d=${JSON.stringify(t).replace(/</gy, "\\\\u003c")}; e=${JSON.stringify(t).replace(/[\\S--<]/gv, "\\\\u003c")}; f=${JSON.stringify(t).replace(/\\|<|a/g, "\\\\u003c")}; g=${JSON.stringify(t).replace(/[^|<|]/g, "\\\\u003c")}; h=${JSON.stringify(t).replace(/|</g, "\\\\u003c")};</script>`; }');
    assert.deepEqual([r3.status, r3.findings.length], ['found', 8]);
    clean('function f(t) { return `<script>a=${JSON.stringify(t).replace(/</g, "\\\\u003c")}; b=${JSON.stringify(t).replace(/[<>]/g, "\\\\u003c")}; c=${JSON.stringify(t).replace(/<|>/g, "\\\\u003c")}; d=${JSON.stringify(t).replaceAll("<", "\\\\u003c")};</script>`; }');
    const r4 = foundExprs('function f(req) { return [`.hero { background-image: url("https://cdn.example.com/${req.query.img}"); }`, `.hero { color: red; background: url(data:image/svg+xml,${req.query.svg}); }`]; }', ['req.query.img', 'req.query.svg']);
    assert.deepEqual(r4.findings.map((f) => f.context), ['css-declaration', 'css-declaration']);
    clean('function f(req) { return [`.hero { background-image: url("https://cdn.example.com/${CSS.escape(req.query.img)}"); }`, `query { theme(color: ${req.query.c}) { id } }`, `{"color": "${req.body.color}"}`]; }');
    foundExprs('function f(req, flag) { const a = req.query.a, b = req.query.b; if (flag ?? ALLOWED.has(a)) return `<style>body { font-family: ${a}; }</style>`; if (ALLOWED.has(b) ?? flag) return `<style>body { font-family: ${b}; }</style>`; }', ['a', 'b']);
    clean('function f(req, flag) { const a = req.query.a; if (flag && ALLOWED.has(a)) return `<style>body { font-family: ${a}; }</style>`; }');
  });
  it('R3 fix 6 + sequential ArrayPattern: property/computed mutations invalidate safe container and chain array defaults', () => {
    foundExprs('function f(req, k) { const o1 = { good: "#0f172a" }; o1.bad = req.query.bad; const c1 = { ...o1 }; const o2 = { good: "#0f172a" }; o2[k] = req.query.bad; const o3 = { good: "Inter" }; o3[req.query.k] = "Roboto"; const L = ["Inter"]; const [a = req.query.a, b = a] = L; return `<style>body { --g: ${o1.good}; --b: ${c1.bad}; --d: ${o1[k]}; --e: ${o2.good}; --f: ${a}; --h: ${b}; }</style>` + `<script>x=${JSON.stringify(o3)};</script>`; }', ['c1.bad', 'o1[k]', 'o2.good', 'a', 'b', 'JSON.stringify(o3)']);
    clean('function f(req) { const k = getKey(), o1 = { good: "#0f172a" }; o1.bad = req.query.bad; const o2 = { good: "#0f172a" }; o2[k] = "Roboto"; const L = ["Inter"]; const [a = "Roboto", b = a] = L; req.query.x = req.body.y; return `<style>body { --g: ${o1.good}; --e: ${o2.good}; --k: ${o2[k]}; --a: ${a}; --b: ${b}; content: "${req.method}"; }</style>`; }');
  });
  it('R4 fixes 1 & 3: mergeBranchTaint strips invalidated safe props; Object.assign invalidates/taints targets', () => {
    foundExprs('function f(req, k, cond) { const o1 = { font: "Inter" }; if (cond) { o1[k] = req.query.bad; } let o2 = { font: "Inter" }; if (cond) { o2 = req.body; } let o3 = { font: "Inter" }; if (cond) { o3 = { font: "Inter", ...req.body }; } const o4 = { font: "Inter" }; Object.assign(o4, req.body); const o5 = { font: "Inter" }; Object.assign(o5, { bad: req.query.bad }); const o6 = { font: "Inter" }; if (cond) Object.assign(o6, req.body); return `<style>body { --a: ${o1.font}; --b: ${o2.font}; --c: ${o3.font}; --d: ${o4.font}; --e: ${o5.font}; --f: ${o6.font}; }</style>`; }', ['o1.font', 'o2.font', 'o3.font', 'o4.font', 'o5.font', 'o6.font']);
    clean('function f(req, cond) { let o1 = { font: "Inter" }; if (cond) { o1 = req.body; return ""; } const o2 = { good: "Inter" }; if (cond) { o2.bad = req.query.bad; } const o3 = { font: "Inter" }; if (cond) { const o3 = req.body; console.log(o3); } const o4 = { font: "Inter" }; Object.assign(o4, { color: "#000" }); const o5 = { font: "Inter" }; Object.assign(o5, getUnknown()); return `<style>body { --a: ${o1.font}; --b: ${o2.good}; --c: ${o3.font}; --d: ${o4.font}; --e: ${o4.color}; --f: ${o5.font}; }</style>`; }');
  });
  it('R4 fixes 2, 4 & 5: CSS data-URI/quoted semicolons, recursive bindPattern/walkFunction, and linear-time regexes', () => {
    const rCss = foundExprs('function f(req) { return [`.h { background-image: url("data:image/svg+xml;utf8,${req.query.svg}"); }`, `.h { background: url(data:image/png;base64,${req.query.img}); }`, `.h { content: "a;${req.query.txt}"; }`, `@import  url("${req.query.u}");`]; }', ['req.query.svg', 'req.query.img', 'req.query.txt', 'req.query.u']);
    assert.deepEqual(rCss.findings.map((f) => f.context), ['css-declaration', 'css-declaration', 'css-declaration', 'css-import']);
    clean('function f(req) { return [`.h { background-image: url("data:image/svg+xml;utf8,${CSS.escape(req.query.svg)}"); }`, `.h { background: url(data:image/png;base64,${escapeCss(req.query.img)}); }`, `.h { content: "a;${CSS.escape(req.query.txt)}"; }`, `.h { padding: "a;${req.query.p}"; }`]; }');
    foundExprs('function f(req) { const S = { x: ["Inter"] }, L = [["Inter"]], P = [["Inter"]]; const { x: [a = req.query.a, b = a] } = S; const [[c = req.query.c, d = c] = ["Inter"]] = L; const m = P.map(([e = req.query.e, g = e]) => `<style>body { --e: ${e}; --g: ${g}; }</style>`); return `<style>body { --a: ${a}; --b: ${b}; --c: ${c}; --d: ${d}; }</style>` + m.join(""); }', ['e', 'g', 'a', 'b', 'c', 'd']);
    clean('function f() { const S = { x: ["Inter"] }, L = [["Inter"]], P = [["Inter"]]; const { x: [a = "Roboto", b = a] } = S; const [[c = "Roboto", d = c] = ["Inter"]] = L; const m = P.map(([e = "Roboto", g = e]) => `<style>body { --e: ${e}; --g: ${g}; }</style>`); return `<style>body { --a: ${a}; --b: ${b}; --c: ${c}; --d: ${d}; }</style>` + m.join(""); }');
    const t0 = Date.now(), pad = ' '.repeat(25000), tag = 'a'.repeat(25000);
    clean(`function f(req) { return [\`@import${pad}; \${req.query.u}\`, \`${'@import '.repeat(15000)}; \${req.query.m}\`, \`${tag}! { color: \${req.query.c}; }\`, \`.a { color:${pad}; \${req.query.x} }\`]; }`);
    assert.ok(Date.now() - t0 < 1000, 'ReDoS regression: regex scan exceeded 1s');
  });
  it('R5 fix: CSS /* ... */ comments stripped before declaration property matching (positive & negative controls)', () => {
    const r = foundExprs('function f(req) { return [`.h { /* padding: 0; */ color: ${req.query.c}; }`, `.h { margin: 0; /* width: 100%; */ background-image: url(${req.query.u}); }`, `.h { /* see https://example.com; */ font-family: ${req.query.f}; }`, `.h { color: /* a; b */ ${req.query.v}; }`, `.h { content: "/* ; */ ${req.query.s}"; }`]; }', ['req.query.c', 'req.query.u', 'req.query.f', 'req.query.v', 'req.query.s']);
    assert.deepEqual(r.findings.map((f) => f.context), ['css-declaration', 'css-declaration', 'css-declaration', 'css-declaration', 'css-declaration']);
    clean('function f(req) { return [`.h { /* color: red; */ padding: ${req.query.p}; }`, `.h { /* font-family: Arial; */ width: ${req.query.w}; }`, `.h { padding: /* a; color: b */ ${req.query.q}; }`]; }');
  });
});
