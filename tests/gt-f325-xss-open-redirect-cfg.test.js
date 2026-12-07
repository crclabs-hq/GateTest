'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { analyzeJsTaint, hasCfgWebSinkCandidate } = require('../src/core/cfg-taint');
const { parseTypeScriptSource, TYPESCRIPT_MISSING_REASON } = require('../src/core/typescript-parser');
const { tsToEstree } = require('../src/core/ts-estree-adapter');
const { ParseIndex } = require('../src/core/parse-index');
const CrossFileTaint = require('../src/modules/cross-file-taint');

let tsCompiler = null;
try { tsCompiler = require('typescript'); } catch {
  try { tsCompiler = require('../website/node_modules/typescript'); } catch { tsCompiler = null; }
}

describe('GT-F.325: AST/CFG XSS & Open Redirect Recall (CWE-79, CWE-601)', () => {
  it('Angular bypassSecurityTrust*: fires on untrusted/route/API values, quiet on literal, sanitized, or removed bypass', () => {
    const vulnRoute = [
      'class SearchComponent {',
      '  filterTable() {',
      '    let q = this.route.snapshot.queryParams.q;',
      '    if (q) { this.searchValue = this.sanitizer.bypassSecurityTrustHtml(q.trim()); }',
      '  }',
      '}',
    ].join('\n');
    const r1 = analyzeJsTaint(vulnRoute, '/app/search.js');
    assert.ok(r1.findings.some((f) => f.sink === 'xss' && f.line === 4), `expected xss, got ${JSON.stringify(r1.findings)}`);

    const vulnScript = [
      'class ProductsComponent {',
      '  trust(tableData) {',
      '    for (let i = 0; i < tableData.length; i += 1) {',
      '      tableData[i].description = this.sanitizer.bypassSecurityTrustScript(tableData[i].description);',
      '    }',
      '  }',
      '}',
    ].join('\n');
    const r2 = analyzeJsTaint(vulnScript, '/app/products.js');
    assert.ok(r2.findings.some((f) => f.sink === 'xss' && f.line === 4), `expected xss, got ${JSON.stringify(r2.findings)}`);

    const vulnResUrl = 'function f(s, r) { return s.bypassSecurityTrustResourceUrl(r.snapshot.queryParams.u); }\n';
    assert.ok(analyzeJsTaint(vulnResUrl, '/app/res.js').findings.some((f) => f.sink === 'xss'));

    const safeControls = [
      'class SafeComponent {',
      '  render(raw) {',
      '    this.searchValue = this.route.snapshot.queryParams.q;',
      '    this.staticVal = this.sanitizer.bypassSecurityTrustHtml("<b>Hello</b>");',
      '    const clean = DOMPurify.sanitize(raw);',
      '    this.cleanVal = this.sanitizer.bypassSecurityTrustHtml(clean);',
      '    this.inlineSan = this.sanitizer.bypassSecurityTrustUrl(escapeHtml(raw));',
      '  }',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeControls, '/app/safe-ng.js').findings, []);
  });

  it('Express/HTTP HTML response XSS: fires on tainted HTML markup, quiet on escaped, res.json, or text/plain', () => {
    const vulnSend = 'app.get("/hi", (req, res) => { res.send(`<h1>Hello ${req.query.name}</h1>`); });\n';
    assert.ok(analyzeJsTaint(vulnSend, '/app/hi.js').findings.some((f) => f.sink === 'xss'));

    const vulnAccum = [
      'function render(req, res) {',
      '  let out = "<div class=\\"card\\">";',
      '  out += req.body.comment;',
      '  out += "</div>";',
      '  res.status(200).end(out);',
      '}',
    ].join('\n');
    assert.ok(analyzeJsTaint(vulnAccum, '/app/card.js').findings.some((f) => f.sink === 'xss' && f.line === 5));

    const safeResponses = [
      'function safe(req, res) {',
      '  res.send(`<h1>Hello ${escapeHtml(req.query.name)}</h1>`);',
      '  res.json({ html: `<h1>${req.query.name}</h1>` });',
      '  res.type("text/plain").send(`<h1>${req.query.name}</h1>`);',
      '  res.send(req.query.challenge);',
      '}',
      'function safeHeader(req, res) {',
      '  res.setHeader("Content-Type", "text/plain; charset=utf-8");',
      '  res.write(`<p>${req.query.q}</p>`);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeResponses, '/app/safe-res.js').findings, []);
  });

  it('Client DOM XSS: fires on location.search/hash/URLSearchParams -> innerHTML/document.write/insertAdjacentHTML, quiet on textContent/DOMPurify', () => {
    const vulnDom = [
      'function showBanner(el) {',
      '  const q = new URLSearchParams(window.location.search).get("q");',
      '  el.innerHTML = q;',
      '  document.write(location.hash.slice(1));',
      '  el.insertAdjacentHTML("beforeend", this.route.snapshot.queryParams.msg);',
      '}',
    ].join('\n');
    const r = analyzeJsTaint(vulnDom, '/app/banner.js');
    assert.strictEqual(r.findings.filter((f) => f.sink === 'xss').length, 3, `expected 3 DOM XSS findings, got ${JSON.stringify(r.findings)}`);

    const safeDom = [
      'function showSafe(el) {',
      '  const q = new URLSearchParams(window.location.search).get("q");',
      '  el.textContent = q;',
      '  el.innerHTML = DOMPurify.sanitize(q);',
      '  el.insertAdjacentHTML("beforeend", escapeHtml(location.hash));',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeDom, '/app/banner-safe.js').findings, []);
  });

  it('Open Redirect: fires on unguarded 1-arg/2-arg res.redirect, res.location, window.location, destructured handler, incomplete slash guard, and substring allowlist', () => {
    const vulnCases = [
      'app.get("/r1", (req, res) => res.redirect(req.query.next));',
      'app.get("/r2", (req, res) => res.redirect(302, req.query.next));',
      'app.post("/r3", (req, res) => res.location(req.body.target));',
      'const r4 = ({ query }, res) => { const to = query.to; res.redirect(to); };',
      'function r5() { const n = new URLSearchParams(location.search).get("next"); window.location.href = n; }',
      'function r6() { location.replace(location.hash.slice(1)); }',
      'function r7(req, res) { const u = req.query.u; if (u.startsWith("/")) res.redirect(u); }',
    ];
    for (const [idx, code] of vulnCases.entries()) {
      const out = analyzeJsTaint(code, `/app/redir-${idx}.js`);
      assert.ok(out.findings.some((f) => f.sink === 'open-redirect'), `case ${idx} should fire open-redirect: ${code}`);
    }

    const vulnAllowlist = [
      'const redirectAllowlist = new Set(["https://example.test/ok"]);',
      'const isRedirectAllowed = (url) => {',
      '  let allowed = false;',
      '  for (const allowedUrl of redirectAllowlist) { allowed = allowed || url.includes(allowedUrl); }',
      '  return allowed;',
      '};',
    ].join('\n');
    assert.ok(analyzeJsTaint(vulnAllowlist, '/app/allow-vuln.js').findings.some((f) => f.sink === 'open-redirect'));
  });

  it('Open Redirect quiet controls: allowlist.has, ALLOWED.includes, isRedirectAllowed, relative-path &&/|| guards, exact === allowlist, query-param encodeURIComponent', () => {
    const safeCases = [
      'function s1(req, res) { const u = req.query.next; if (allowlist.has(u)) return res.redirect(u); return res.status(400).end(); }',
      'function s2(req, res) { const u = req.query.next; if (ALLOWED_URLS.includes(u)) return res.redirect(302, u); return res.end(); }',
      'const s3 = ({ query }, res) => { const to = query.to; if (security.isRedirectAllowed(to)) res.redirect(to); };',
      'function s4(req, res) { const u = req.query.next; if (typeof u === "string" && u.startsWith("/") && !u.startsWith("//")) res.redirect(u); }',
      'function s5(req, res) { const u = req.query.next; if (!u.startsWith("/") || u.startsWith("//")) return res.status(400).end(); res.redirect(u); }',
      'function s6(req, res) { let r = getLoginUrl(); r += "?next=" + encodeURIComponent(req.url); return res.redirect(r); }',
      'function s7(req, res) { res.redirect("/dashboard"); }',
      'const isRedirectAllowed = (url) => { let ok = false; for (const a of redirectAllowlist) { ok = ok || url === a; } return ok; };',
    ];
    for (const [idx, code] of safeCases.entries()) {
      const out = analyzeJsTaint(code, `/app/redir-safe-${idx}.js`);
      assert.deepStrictEqual(out.findings, [], `safe case ${idx} should be quiet, got ${JSON.stringify(out.findings)}`);
    }

    if (tsCompiler) {
      const tsSafe = 'export const isRedirectAllowed = (url: string) => { let ok = false; for (const a of list) { ok = ok || url === a; } return ok; };\n';
      assert.deepStrictEqual(analyzeJsTaint(tsSafe, '/app/safe.ts', { ts: tsCompiler }).findings, []);
    }
  });

  it('Self-href reload control pairs: quiet on unmodified current-page URL reloads, fires on XSS, extraction, transform, mixed taint, shadowed bindings, server sinks, optional chaining, and multi-arg methods', () => {
    const safeReloads = [
      'window.location.href = window.location.href;',
      'window.location.href = ((_a = this.location) === null || _a === void 0 ? void 0 : _a.toString()) || window.location.href;',
      'window.location.href = this.location?.toString() || window.location.href;',
      'const cur = document.URL; window.location.replace(cur);',
      'window.location.assign(String(document.documentURI.trim()));',
      'let u = null; u ||= window.location.href; window.location.href = u;',
      'window.location.href ||= window.location.href;',
      'function visit(location) { window.location.href = location.href; }',
      'function go() { const location = new URL("/home", window.location.origin); window.location.href = location.href; }',
      'function f(req, xs) { const next = req.query.next; xs.forEach((next) => { window.location.href = next; }); }',
      'window.location.href += CommonParams.get(\'arg_separator\') + \'session_expired=1\';',
      'const suffix = \'#section\'; window.location.href += suffix;',
      'window.location.href += `#${section}`;',
    ];
    for (const [idx, code] of safeReloads.entries()) {
      const out = analyzeJsTaint(code, `/app/self-reload-${idx}.js`);
      assert.strictEqual(out.findings.filter((f) => f.sink === 'open-redirect').length, 0,
        `self-reload ${idx} should not fire open-redirect, got ${JSON.stringify(out.findings)}`);
    }

    const xssOnSelfHref = analyzeJsTaint('function f(el) { el.innerHTML = window.location.href; }', '/app/self-href-xss.js');
    assert.ok(xssOnSelfHref.findings.some((f) => f.sink === 'xss'),
      `window.location.href -> innerHTML must still fire xss, got ${JSON.stringify(xssOnSelfHref.findings)}`);

    const xssLogicalAssign = analyzeJsTaint('function f(req, s) { let h = "<b>ok</b>"; h ||= req.query.x; s.bypassSecurityTrustHtml(h); }', '/app/logical-assign-xss.js');
    assert.ok(xssLogicalAssign.findings.some((f) => f.sink === 'xss'),
      `logical assignment taint must invalidate constVars/sanXssVars for xss, got ${JSON.stringify(xssLogicalAssign.findings)}`);

    const domXssShadowedGlobals = [
      'export function mount(window, document) { document.write(window.location.search); }',
      'function f(el) { const { location } = window; el.innerHTML = location.hash; }',
    ];
    for (const [idx, code] of domXssShadowedGlobals.entries()) {
      const out = analyzeJsTaint(code, `/app/dom-xss-global-param-${idx}.js`);
      assert.ok(out.findings.some((f) => f.sink === 'xss'),
        `dom xss with window/document/location binding ${idx} must still fire xss: ${code}`);
    }

    const vulnRedirects = [
      'const next = new URL(window.location.href).searchParams.get("next"); window.location.href = next;',
      'window.location.href = window.location.href.slice(10);',
      'window.location.href = window.location.href.split("next=")[1];',
      'function f(req) { window.location.href = req.query.next || window.location.href; }',
      'window.location.href = location.pathname;',
      'window.location.href = window.location.href + "?next=1";',
      'window.location.href = `${window.location.href}?next=1`;',
      // 1. Compound logical assignments preserve attacker taint
      'function f(req) { let u = req.query.next; u ||= window.location.href; window.location.href = u; }',
      'function f(req) { let u = req.query.next; u ??= window.location.href; window.location.href = u; }',
      'function f(req) { let u = req.query.next; u &&= window.location.href; window.location.href = u; }',
      // 2. Inline/chained assignment expressions return updated LHS taint
      'function f(req) { let u = req.query.next; window.location.href = (u += window.location.href); }',
      'function f(req) { let u = req.query.next; window.location.href = (u ||= window.location.href); }',
      'function f(req) { let u = req.query.next; window.location.href = (u ??= window.location.href); }',
      'function f() { let u = window.location.href; window.location.href = (u += "?next=1"); }',
      // 3. Shadowed local bindings & server-side redirect sinks never suppressed by selfHref
      'function handler({ query: location }, res) { res.redirect(location.href); }',
      'function handler(req) { const location = req.body; window.location.href = location.href; }',
      'function handler(req) { const document = req.query; window.location.href = document.URL; }',
      'function handler(req) { const window = { location: { href: req.query.next } }; location.replace(window.location.href); }',
      'function handler(req, res) { res.redirect(window.location.href); }',
      'function handler(req, res) { res.location(document.URL); }',
      // 4. Optional chaining (ChainExpression) taint propagation
      'function f(req) { window.location.href = req.query?.next || window.location.href; }',
      'function f() { window.location.href = new URLSearchParams(window.location.search)?.get("next") || window.location.href; }',
      'function f(req) { const location = req.body; window.location.href = location?.href; }',
      // 5. Multi-argument PROP_METHODS merge all argument taints
      'function f(req, obj) { window.location.href = obj.toString(window.location.href, req.query.next); }',
      'function f(req, obj) { window.location.href = obj.replace(window.location.href, req.query.next); }',
      // 6. Untainted window/document/location bindings still track client taint sources
      'const init = (window) => { window.location.href = new URLSearchParams(window.location.search).get("next"); };',
      // 7. Member & computed-member compound assignments (+=, ||=, ??=, &&=) preserve LHS taint
      'function f(req) { const obj = { u: req.query.next }; window.location.href = (obj.u ||= window.location.href); }',
      'function f(req) { const obj = { u: req.query.next }; window.location.href = (obj.u ??= window.location.href); }',
      'function f(req) { const obj = { u: req.query.next }; window.location.href = (obj.u &&= window.location.href); }',
      'function f(req) { const arr = [req.query.next]; window.location.href = (arr[0] += window.location.href); }',
      'function f(req) { const arr = [req.query.next]; window.location.href = (arr[0] ||= window.location.href); }',
      'function f(req) { const arr = [req.query.next]; window.location.href = (arr[0] ??= window.location.href); }',
      'function f(req) { const arr = [req.query.next]; window.location.href = (arr[0] &&= window.location.href); }',
      'window.location.href += window.location.href;',
      'function f(req) { window.location.href += req.query.next; }',
      'function f(req) { window.location.href ||= req.query.next; }',
      // 8. Object/Array literals never preserve selfHref
      'window.location.href = [\'//evil.com\', window.location.href];',
      'window.location.href = { a: \'//evil.com\', b: window.location.href };',
    ];
    for (const [idx, code] of vulnRedirects.entries()) {
      const out = analyzeJsTaint(code, `/app/self-href-vuln-${idx}.js`);
      assert.ok(out.findings.some((f) => f.sink === 'open-redirect'),
        `vuln redirect ${idx} must still fire open-redirect: ${code}`);
    }
  });

  it('Juice Shop XSS & Open Redirect recall controls: explicit text/html res.send, Observable queryParams -> bypassSecurityTrustHtml, res.writeHead Location, and URL host/origin allowlists', () => {
    for (const code of [
      'app.get("/greet", (req, res) => { res.set("Content-Type", "text/html"); res.send(req.query.q); });',
      'app.get("/greet2", (req, res) => { res.type("text/html").send(req.query.q); });',
      'app.post("/preview", (req, res) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(req.body.html); });',
      'class SearchComponent { init() { this.route.queryParams.subscribe((params) => { this.v = this.sanitizer.bypassSecurityTrustHtml(params.q); }); } }',
      'function render(el) { el.innerHTML += decodeURIComponent(window.location.hash.slice(1)); }',
    ]) assert.ok(analyzeJsTaint(code, '/app/js-xss.js').findings.some((f) => f.sink === 'xss'), code);
    for (const code of [
      'app.get("/s1", (req, res) => { res.set("Content-Type", "text/html"); res.send(escapeHtml(req.query.q)); });',
      'app.get("/s2", (req, res) => { res.type("text/html").type("text/plain").send(req.query.q); });',
      'app.get("/s3", (req, res) => { res.set("Content-Type", "text/html"); res.send(DOMPurify.sanitize(req.body.html)); });',
    ]) assert.deepStrictEqual(analyzeJsTaint(code, '/app/js-xss-safe.js').findings, [], code);
    for (const code of [
      'app.get("/redirect", (req, res) => { res.redirect(req.query.to); });',
      'function h(req, res) { res.writeHead(302, { Location: req.query.to }); res.end(); }',
      'function h(req, res) { res.writeHead(301, "Moved", { location: req.query.to }); res.end(); }',
      'function h(req, res) { const to = req.query.to; if (!DENYLIST.has(new URL(to).hostname)) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; if (ALLOWED_PROTOS.has(new URL(to).protocol)) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; if (to.startsWith("https://trusted.example")) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; if (new URL(to).protocol === "https:") res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === req.headers.origin) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin !== "https://example.com") res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const exp = req.query.host; const u = new URL(to); if (u.hostname === exp) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === u.origin) res.redirect(to); }',
      'function h(req, res, evilVar) { const to = req.query.to; const u = new URL(to); if (u.origin === evilVar) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const evilVar = getUntrusted(req); const u = new URL(to); if (u.origin === evilVar) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === undefined) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const u = new URL(to); if (u.hostname === req.hostname) res.redirect(to); }',
      'function h(ctx, res) { const to = ctx.query.to; const u = new URL(to); if (u.origin === ctx.headers.origin) res.redirect(to); }',
      'function h(event, res) { const to = event.body.to; const u = new URL(to); if (u.origin === event.headers.origin) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin == "null") res.redirect(to); }',
      'function h(req, res, opts) { const to = req.query.to; const u = new URL(to); if (u.origin === opts.evilOrigin) res.redirect(to); }',
      'function h(req, res, other) { const to = req.query.to; if (new URL(to).origin === other) res.redirect(to); }',
      'function h(req, res) { const to = req.query.to; const origin = req.headers.origin; const u = new URL(to, origin); if (u.origin === origin) res.redirect(to); }',
    ]) assert.ok(analyzeJsTaint(code, '/app/js-redir.js').findings.some((f) => f.sink === 'open-redirect'), code);
    for (const code of [
      'function s1(req, res) { const to = req.query.to; if (ALLOWED_HOSTS.has(new URL(to).hostname)) return res.redirect(to); return res.status(400).end(); }',
      'function s2(req, res) { const to = req.query.to; const parsed = new URL(to); if (ALLOWED_HOSTS.has(parsed.host)) return res.redirect(to); return res.status(400).end(); }',
      'function s3(req, res) { const to = req.query.to; const parsed = new URL(to); if (!ALLOWED_ORIGINS.includes(parsed.origin)) return res.status(400).end(); res.redirect(to); }',
      'function s4(req, res) { res.writeHead(302, { Location: "/dashboard" }); res.end(); }',
      'function s5(req, res) { const to = req.query.to; if (ALLOWED_HOSTS.has(new URL(to).hostname)) { res.writeHead(302, { Location: to }); } res.end(); }',
      'function s6(req, res, flag) { const to = req.query.to; const parsed = new URL(to); if (flag) log(1); else log(2); if (ALLOWED_HOSTS.has(parsed.host)) return res.redirect(to); return res.status(400).end(); }',
      'function s7(req, res, origin) { const to = req.query.to; if (new URL(to, origin).origin === origin) return res.redirect(to); return res.status(400).end(); }',
      'function s8(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === "https://example.com") return res.redirect(to); return res.status(400).end(); }',
      'function s9(req, res) { const to = req.query.to; const u = new URL(to); if (u.hostname === "example.com") return res.redirect(to); return res.status(400).end(); }',
      'function s10(req, res, origin) { const to = req.query.to; const u = new URL(to, origin); if (u.origin !== origin) return res.status(400).end(); res.redirect(to); }',
      'function s11(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin !== "https://example.com") return res.status(400).end(); res.redirect(to); }',
      'function s12(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === window.location.origin) return res.redirect(to); return res.status(400).end(); }',
      'const ALLOWED_ORIGIN = "https://example.com"; function s13(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === ALLOWED_ORIGIN) return res.redirect(to); return res.status(400).end(); }',
      'function s14(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === process.env.APP_ORIGIN) return res.redirect(to); return res.status(400).end(); }',
      'function s15(req, res) { const to = req.query.to; const u = new URL(to); if (u.origin === config.origin) return res.redirect(to); return res.status(400).end(); }',
      'function s16(req, res) { const to = req.query.to; const u = new URL(to); if (u.hostname === self.location.hostname) return res.redirect(to); return res.status(400).end(); }',
      'function s17(req, res) { const to = req.query.to; const u = new URL(to); if (u.host === settings.host) return res.redirect(to); return res.status(400).end(); }',
    ]) assert.deepStrictEqual(analyzeJsTaint(code, '/app/js-redir-safe.js').findings, [], code);
  });

  it('hasCfgWebSinkCandidate pre-filter: matches web-sink/Angular/redirect candidates and stays quiet on plain utility code', () => {
    for (const src of [
      'this.sanitizer.bypassSecurityTrustHtml(q)',
      'this.route.snapshot.queryParams.q',
      'const isRedirectAllowed = (u) => u.includes(a);',
      'const isAllowedRedirect = (u) => u.includes(a);',
      'const allowRedirect = (u) => u.includes(a);',
      'const h = ({ query }, res) => res.redirect(query.to);',
      'const h = ({ user, query }, res) => res.redirect(query.to);',
      'const h = ({ a, params }, res) => res.redirect(params.next);',
      'el.innerHTML = location.hash.slice(1);',
    ]) assert.strictEqual(hasCfgWebSinkCandidate(src), true, src);
    for (const src of [
      'export function add(a, b) { return a + b; }',
      'const map = new Map([["a", 1]]); export default map;',
    ]) assert.strictEqual(hasCfgWebSinkCandidate(src), false, src);
  });

  it('parseTypeScriptSource class-method fragments: exact line/column/byte offsets, firing & quiet controls, and invalid syntax rejection', () => {
    if (!tsCompiler) return;
    const methodFrag = 'filterTable () {\n  const q: string = this.route.snapshot.queryParams.q;\n  if (q) {\n    this.searchValue = this.sanitizer.bypassSecurityTrustHtml(q.trim());\n  }\n}';
    const parsed = parseTypeScriptSource(tsCompiler, '/app/localXss.ts', methodFrag, tsCompiler.ScriptKind.TS);
    assert.strictEqual(parsed.ok, true);
    const methodNode = tsToEstree(parsed.ast, parsed.ast, tsCompiler).body[0].body[0];
    assert.strictEqual(methodFrag.slice(methodNode.start, methodNode.start + 11), 'filterTable');
    assert.deepStrictEqual([methodNode.loc.start.line, methodNode.loc.start.column], [1, 0]);
    const vuln = analyzeJsTaint(methodFrag, '/app/localXss.ts', { ts: tsCompiler });
    assert.strictEqual(vuln.status, 'analyzed');
    assert.ok(vuln.findings.some((f) => f.sink === 'xss' && f.line === 4), JSON.stringify(vuln.findings));
    const quietFrag = 'filterTable () {\n  const q: string = this.route.snapshot.queryParams.q;\n  if (q) { this.searchValue = q.trim(); }\n}';
    assert.deepStrictEqual(analyzeJsTaint(quietFrag, '/app/localXss-safe.ts', { ts: tsCompiler }).findings, []);
    for (const bad of ['filterTable () { const x = ; }', 'private foo: number = 1;', 'a = 1; } class B {']) {
      assert.strictEqual(parseTypeScriptSource(tsCompiler, '/app/bad.ts', bad, tsCompiler.ScriptKind.TS).ok, false, `must stay parse_error: ${bad}`);
    }
  });

  it('tsToEstree Constructor/GetAccessor/SetAccessor: fires XSS in fragment & full class and stays quiet on literal/sanitized controls', async () => {
    if (!tsCompiler) return;
    const ctorFrag = 'constructor(private route: ActivatedRoute, private sanitizer: DomSanitizer) {\n  const q = this.route.snapshot.queryParams.q;\n  this.v = this.sanitizer.bypassSecurityTrustHtml(q);\n}\n';
    const fullCls = `export class Comp {\n  ${ctorFrag}  get safeHtml() { const q = this.route.snapshot.queryParams.q; return this.sanitizer.bypassSecurityTrustHtml(q); }\n  set html(q: string) { this.v = this.sanitizer.bypassSecurityTrustHtml(q); }\n}\n`;
    const est = tsToEstree(parseTypeScriptSource(tsCompiler, '/app/c.ts', fullCls, tsCompiler.ScriptKind.TS).ast, parseTypeScriptSource(tsCompiler, '/app/c.ts', fullCls, tsCompiler.ScriptKind.TS).ast, tsCompiler);
    assert.deepStrictEqual(est.body[0].body.map((m) => `${m.type}:${m.kind}`), ['MethodDefinition:constructor', 'MethodDefinition:get', 'MethodDefinition:set']);
    assert.ok(analyzeJsTaint(ctorFrag, '/app/ctor-frag.ts', { ts: tsCompiler }).findings.some((f) => f.sink === 'xss' && f.line === 3));
    const fullOut = analyzeJsTaint(fullCls, '/app/ctor-full.ts', { ts: tsCompiler });
    assert.strictEqual(fullOut.findings.filter((f) => f.sink === 'xss').length, 3, JSON.stringify(fullOut.findings));
    const quietCls = 'export class Safe {\n  constructor(private route: ActivatedRoute, private sanitizer: DomSanitizer) { const q = this.route.snapshot.queryParams.q; this.v = this.sanitizer.bypassSecurityTrustHtml(DOMPurify.sanitize(q)); }\n  get safeHtml() { return this.sanitizer.bypassSecurityTrustHtml("<b>ok</b>"); }\n  set html(q: string) { this.v = this.sanitizer.bypassSecurityTrustHtml(escapeHtml(q)); }\n}\n';
    assert.deepStrictEqual(analyzeJsTaint(quietCls, '/app/ctor-safe.ts', { ts: tsCompiler }).findings, []);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f325-ctor-'));
    try {
      fs.writeFileSync(path.join(root, 'ctor.ts'), fullCls);
      const checks = [];
      await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root, _parseIndex: new ParseIndex(root, { ts: tsCompiler }) });
      assert.strictEqual(checks.filter((c) => !c.passed && /taint:sink:dom-inject/.test(c.rule)).length, 3);
      assert.deepStrictEqual(checks.filter((c) => c.notChecked), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('CrossFileTaintModule end-to-end: fires XSS & open-redirect without req.* pre-filter and stays quiet on safe neighbours', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f325-cft-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      const fixtures = {
        'src/vuln-angular.js': 'class SearchComp {\n  filterTable() {\n    const q = this.route.snapshot.queryParams.q;\n    this.v = this.sanitizer.bypassSecurityTrustHtml(q);\n  }\n}',
        'src/safe-angular.js': 'class SafeComp {\n  filterTable() {\n    const q = this.route.snapshot.queryParams.q;\n    this.v = this.sanitizer.bypassSecurityTrustHtml(DOMPurify.sanitize(q));\n  }\n}',
        'src/vuln-redirect.js': 'const allow = new Set(["https://example.test/ok"]);\nexport const isRedirectAllowed = (url) => {\n  let ok = false;\n  for (const a of allow) { ok = ok || url.includes(a); }\n  return ok;\n};',
        'src/safe-redirect.js': 'const allow = new Set(["https://example.test/ok"]);\nexport const isRedirectAllowed = (url) => {\n  let ok = false;\n  for (const a of allow) { ok = ok || url === a; }\n  return ok;\n};',
        'src/vuln-destructured.js': 'export const go = ({ query }, res) => { res.redirect(query.to); };\n',
        'src/safe-destructured.js': 'export const go = ({ query }, res) => { const to = query.to; if (allowlist.has(to)) res.redirect(to); };\n',
        'src/vuln-destructured-href.js': 'export const greet = ({ query }, res) => { res.send(`<a href="${query.next}">Continue</a>`); };\n',
        'src/safe-mail-template.js': 'function escapeHtml(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;"); }\nfunction mailShell(title, link) { const html = `<div><h1>${escapeHtml(title)}</h1><a href="${escapeHtml(link)}">Open</a></div>`; return { text: title, html }; }\nexport function verifyEmail({ to, link }) { const body = mailShell("Confirm", link); return { to, subject: "Confirm", ...body }; }\n',
      };
      for (const [rel, body] of Object.entries(fixtures)) fs.writeFileSync(path.join(root, rel), body);
      const checks = [];
      await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
      const failed = checks.filter((c) => !c.passed);
      assert.ok(failed.some((c) => c.file === 'src/vuln-angular.js' && /dom-inject/.test(c.rule) && c.line === 4), JSON.stringify(failed));
      assert.ok(failed.some((c) => c.file === 'src/vuln-redirect.js' && /redirect/.test(c.rule) && c.line === 4), JSON.stringify(failed));
      assert.ok(failed.some((c) => c.file === 'src/vuln-destructured.js' && /redirect/.test(c.rule) && c.line === 1), JSON.stringify(failed));
      assert.ok(failed.some((c) => c.file === 'src/vuln-destructured-href.js' && /dom-inject/.test(c.rule) && c.line === 1), JSON.stringify(failed));
      for (const q of ['src/safe-angular.js', 'src/safe-redirect.js', 'src/safe-destructured.js', 'src/safe-mail-template.js']) assert.deepStrictEqual(failed.filter((c) => c.file === q), [], q);
      assert.deepStrictEqual(checks.filter((c) => c.notChecked), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('CrossFileTaintModule three-state honesty: emits cross-file-taint:not-checked on parser_unavailable and parse_error (never silent pass)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f325-honest-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/vuln-angular.ts'), 'export class S { constructor(private route: any, private sanitizer: any) { this.v = this.sanitizer.bypassSecurityTrustHtml(this.route.snapshot.queryParams.q); } }\n');
      const noTsChecks = [];
      await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { noTsChecks.push({ rule, passed, ...meta }); } }, { projectRoot: root, _parseIndex: { parse: () => ({ ok: false, reason: 'parser_unavailable', error: TYPESCRIPT_MISSING_REASON }) } });
      const nc1 = noTsChecks.find((c) => c.rule === 'cross-file-taint:not-checked' && c.notChecked === true);
      assert.ok(nc1 && nc1.partial === true && nc1.reasonKind === 'tool-missing' && nc1.status === 'parser_unavailable' && nc1.message.includes('src/vuln-angular.ts') && nc1.message.includes(TYPESCRIPT_MISSING_REASON), JSON.stringify(noTsChecks));
      fs.writeFileSync(path.join(root, 'src/broken.ts'), 'export class Broken { f() { const q = this.route.snapshot.queryParams.q; const x = ; this.sanitizer.bypassSecurityTrustHtml(q); } }\n');
      fs.unlinkSync(path.join(root, 'src/vuln-angular.ts'));
      const badChecks = [];
      const badIdx = tsCompiler ? new ParseIndex(root, { ts: tsCompiler }) : { parse: () => ({ ok: false, reason: 'parse_error', error: 'Expression expected.' }) };
      await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { badChecks.push({ rule, passed, ...meta }); } }, { projectRoot: root, _parseIndex: badIdx });
      const nc2 = badChecks.find((c) => c.rule === 'cross-file-taint:not-checked' && c.notChecked === true);
      assert.ok(nc2 && nc2.partial === true && nc2.reasonKind === 'file-unreadable' && nc2.status === 'parse_error' && nc2.message.includes('src/broken.ts') && nc2.message.includes('parse_error'), JSON.stringify(badChecks));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('GT-F.325 proof artifact records real Juice Shop XSS & redirect > 0, honest unparsedFiles, NodeGoat floor, and 0 blocking negative-control FPs', () => {
    const proofPath = path.join(__dirname, '..', 'docs', 'proofs', 'gt-f325-xss-open-redirect-recall-2026-12-07.json');
    const proof = JSON.parse(fs.readFileSync(proofPath, 'utf8'));
    assert.strictEqual(proof.milestone, 'GT-F.325');
    assert.match(proof.juiceShopCodefixes.sha, /^[0-9a-f]{40}$/);
    assert.strictEqual(proof.juiceShopCodefixes.trusted, true);
    assert.ok(proof.juiceShopCodefixes.cwe79.tp > 0 && proof.juiceShopCodefixes.cwe79.fp === 0);
    assert.ok(proof.juiceShopCodefixes.cwe601.tp > 0);
    assert.ok(proof.juiceShopFullApp.appFindings.some((f) => f.sink === 'dom-inject'));
    assert.ok(proof.juiceShopFullApp.appFindings.some((f) => f.sink === 'redirect'));
    assert.strictEqual(proof.juiceShopFullApp.unparsedFiles, proof.juiceShopFullApp.notCheckedFiles.length);
    assert.ok(proof.juiceShopFullApp.unparsedFiles > 0);
    assert.strictEqual(proof.juiceShopFullApp.productionAppUnparsedFiles, 0);
    assert.strictEqual(proof.nodeGoatFloor.ok, true);
    assert.ok(proof.nodeGoatFloor.blocking >= proof.nodeGoatFloor.floor);
    assert.strictEqual(proof.nodeGoatFloor.plantedFiring, proof.nodeGoatFloor.plantedTotal);
    assert.strictEqual(proof.negativeControls.blockingXssOrRedirectFindings, 0);
    assert.strictEqual(proof.precisionGovernance.ruleStandingModified, false);
    for (const r of proof.negativeControls.repos) {
      assert.match(r.sha, /^[0-9a-f]{40}$/, r.id);
      assert.strictEqual(r.crossFileTaintBlocking, 0, r.id);
    }
  });
});
