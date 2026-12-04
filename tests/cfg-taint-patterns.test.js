'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { analyzeJsTaint } = require('../src/core/cfg-taint');

describe('JS/TS Generalizable AST/CFG Security Pattern Provers', () => {
  it('structural redirect sanitizer: recognizes arbitrary helper names stripping leading slashes (regex & loop+slice)', () => {
    const safeRegexHelper = [
      'function cleanPrefix(p) { return p.replace(/^\\/+/, "/"); }',
      'function handle(req, res) {',
      '  const u = parseurl.original(req);',
      '  u.pathname = cleanPrefix(u.pathname + "/");',
      '  res.setHeader("Location", url.format(u));',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeRegexHelper, '/app/r1.js').findings, []);

    const safeLoopHelper = [
      'function trimExtraSlashes(s) {',
      '  let idx = 0;',
      '  while (s.charCodeAt(idx) === 47) idx += 1;',
      '  return "/" + s.slice(idx);',
      '}',
      'function handle(req, res) {',
      '  const u = parseurl.original(req);',
      '  u.pathname = trimExtraSlashes(u.pathname + "/");',
      '  res.setHeader("Location", url.format(u));',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeLoopHelper, '/app/r2.js').findings, []);

    const vulnRawLoc = [
      'function setLocation(url) {',
      '  let loc = url;',
      '  if (url === "back") { loc = this.req.get("Referrer") || "/"; }',
      '  return this.set("Location", loc);',
      '}',
    ].join('\n');
    const out = analyzeJsTaint(vulnRawLoc, '/app/r3.js');
    assert.ok(out.findings.some((f) => f.sink === 'open-redirect'), `expected open-redirect, got ${JSON.stringify(out.findings)}`);

    const safeEncodedRef = [
      'function setLocationSafe(url) {',
      '  let loc = url;',
      '  if (url === "back") { loc = this.req.get("Referrer") || "/"; }',
      '  return this.set("Location", encodeUrl(loc));',
      '}',
      'function backRedirect(req, res) {',
      '  return res.redirect(req.get("Referrer") || "/");',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeEncodedRef, '/app/r4.js').findings, []);
  });

  it('prototype pollution prover: catches unguarded stepped traversal and recursive merge while respecting guards', () => {
    const vulnStepped = [
      'function setNested(target, parts, val) {',
      '  let cur = target;',
      '  for (let i = 0; i < parts.length - 1; i += 1) {',
      '    const key = parts[i];',
      '    cur = cur[key] || (cur[key] = {});',
      '  }',
      '  cur[parts[parts.length - 1]] = val;',
      '}',
    ].join('\n');
    const r1 = analyzeJsTaint(vulnStepped, '/app/pp1.js');
    assert.ok(r1.findings.some((f) => f.sink === 'prototype-pollution'), `expected prototype-pollution, got ${JSON.stringify(r1.findings)}`);

    const vulnRecursive = [
      'function deepMerge(dst, src) {',
      '  for (const k in src) {',
      '    if (typeof src[k] === "object") {',
      '      dst[k] = deepMerge(dst[k] || {}, src[k]);',
      '    } else {',
      '      dst[k] = src[k];',
      '    }',
      '  }',
      '  return dst;',
      '}',
    ].join('\n');
    const r2 = analyzeJsTaint(vulnRecursive, '/app/pp2.js');
    assert.ok(r2.findings.some((f) => f.sink === 'prototype-pollution'), `expected prototype-pollution, got ${JSON.stringify(r2.findings)}`);

    const safeDenylist = [
      'function setNestedSafe(target, parts, val) {',
      '  let cur = target;',
      '  for (let i = 0; i < parts.length - 1; i += 1) {',
      '    const key = parts[i];',
      '    if (key === "__proto__" || key === "constructor" || key === "prototype") return;',
      '    cur = cur[key] || (cur[key] = {});',
      '  }',
      '  cur[parts[parts.length - 1]] = val;',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeDenylist, '/app/pp3.js').findings, []);

    const safeNullProtoAndHasOwn = [
      'function buildMap(keys, val) {',
      '  let cur = Object.create(null);',
      '  for (const k of keys) { cur = cur[k] || (cur[k] = Object.create(null)); }',
      '  cur[keys[0]] = val;',
      '}',
      'function mergeOwn(dst, src) {',
      '  for (const k in src) {',
      '    if (!Object.hasOwn(src, k)) continue;',
      '    dst[k] = typeof src[k] === "object" ? mergeOwn({}, src[k]) : src[k];',
      '  }',
      '  return dst;',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeNullProtoAndHasOwn, '/app/pp4.js').findings, []);
  });

  it('server-side <a href> XSS prover: catches unvalidated href interpolation and allows validated schemes/prefixes', () => {
    const vulnHref = [
      'function renderRedirect(target) {',
      '  const body = "<p>Moving to <a href=\\"" + escapeHtml(target) + "\\">link</a></p>";',
      '  return body;',
      '}',
    ].join('\n');
    const r1 = analyzeJsTaint(vulnHref, '/app/href-vuln.js');
    assert.ok(r1.findings.some((f) => f.sink === 'xss'), `expected xss finding, got ${JSON.stringify(r1.findings)}`);

    const safeHref = [
      'function renderSafe(target) {',
      '  const u = new URL(target, "https://example.test");',
      '  return `<p><a href="${u.href}">link</a></p>`;',
      '}',
      'function renderStaticPrefix(slug) {',
      '  return `<a href="/docs/${escapeHtml(slug)}">docs</a>`;',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeHref, '/app/href-safe.js').findings, []);
  });

  it('two-pass static-file path-traversal containment prover: catches sibling prefix and conditional-only .. bypasses', () => {
    const vulnPrefix = [
      'function serveAsset(rootDir, relPath) {',
      '  const full = path.join(rootDir, relPath);',
      '  if (full.indexOf(rootDir) !== 0) return 403;',
      '  return fs.stat(full, onStat);',
      '}',
    ].join('\n');
    const r1 = analyzeJsTaint(vulnPrefix, '/app/pt1.js');
    assert.ok(r1.findings.some((f) => f.sink === 'path-traversal'), `expected path-traversal, got ${JSON.stringify(r1.findings)}`);

    const vulnConditionalDotDot = [
      'function serveFile(root, relPath) {',
      '  if (!root && relPath.includes("..")) return 403;',
      '  const full = path.join(root, relPath);',
      '  return fs.createReadStream(full);',
      '}',
    ].join('\n');
    const r2 = analyzeJsTaint(vulnConditionalDotDot, '/app/pt2.js');
    assert.ok(r2.findings.some((f) => f.sink === 'path-traversal'), `expected path-traversal, got ${JSON.stringify(r2.findings)}`);

    const safeRootSep = [
      'function serveSafeSep(rootDir, relPath) {',
      '  const full = path.join(rootDir, relPath);',
      '  if (!full.startsWith(rootDir + path.sep)) return 403;',
      '  return fs.stat(full, onStat);',
      '}',
      'function serveSafeNorm(root, relPath) {',
      '  const clean = path.normalize(path.join(path.sep, relPath));',
      '  const full = path.join(root, clean);',
      '  return fs.createReadStream(full);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(analyzeJsTaint(safeRootSep, '/app/pt3.js').findings, []);
  });

  it('ReDoS & broken regex replacement backreference prover (control pairs)', () => {
    const vulnRedos = 'const BAD_RE = /^(a+)+$/;\nconst BAD_BACKREF = s => s.replace(/(?=foo)/g, "$1bar");\n';
    const r1 = analyzeJsTaint(vulnRedos, '/app/re-vuln.js');
    const redosHits = r1.findings.filter((f) => f.sink === 'redos');
    assert.strictEqual(redosHits.length, 2, `expected 2 redos hits, got ${JSON.stringify(r1.findings)}`);

    const safeRegex = 'const OK_RE = /^[a-z0-9_-]+$/;\nconst OK_BACKREF = s => s.replace(/(foo)/g, "$1bar");\n';
    assert.deepStrictEqual(analyzeJsTaint(safeRegex, '/app/re-safe.js').findings, []);
  });

  it('<a href> prover: a filesystem listing (axios examples/server.js) is reported unproven, a request value proven', () => {
    const listing = [
      "import fs from 'fs';",
      'const dirs = listDirs(__dirname);',
      'function listDirs(root) {',
      '  const out = [];',
      '  for (const f of fs.readdirSync(root)) out.push(f);',
      '  return out;',
      '}',
      'function tpl() {',
      '  const links = dirs.map(function (dir) {',
      "    const url = '/' + dir;",
      "    return '<li><a href=\"' + url + '\">' + url + '</a></li>';",
      '  });',
      "  return '<ul>' + links.join('') + '</ul>';",
      '}',
    ].join('\n');
    const reported = (code) => analyzeJsTaint(code, '/app/server.js').findings.map((f) => [f.sink, f.proven]);
    assert.deepStrictEqual(reported(listing), [['xss', false]], 'file names may be user-written: reported, unproven');

    const axiosShape = [
      "import path from 'path'; import url from 'url';",
      'let dirs;',
      'const __filename = url.fileURLToPath(import.meta.url);',
      'const __dirname = path.dirname(__filename);',
      'function listDirs(root) { const files = fs.readdirSync(root); const dirs = []; for (const f of files) dirs.push(f); return dirs; }',
      'function tpl() {',
      "  const links = dirs.map(function (dir) { const url = '/' + dir; return '<li><a href=\"' + url + '\">' + url + '</a></li>'; });",
      "  return '<ul>' + links.join('') + '</ul>';",
      '}',
      'dirs = listDirs(__dirname);',
      'http.createServer(function (req, res) { let url = req.url; res.end(tpl()); });',
    ].join('\n');
    assert.deepStrictEqual(reported(axiosShape), [['xss', false]], 'a handler-local `url` must not poison the template scope');

    const request = [
      'function page(req) {',
      '  const url = req.query.next;',
      "  return '<li><a href=\"' + url + '\">go</a></li>';",
      '}',
    ].join('\n');
    assert.ok(analyzeJsTaint(request, '/app/page.js').findings.some((f) => f.sink === 'xss'), 'req.query into href must fire');

    const proven = (code) => analyzeJsTaint(code, '/app/pr.js').findings.filter((f) => f.source === 'unvalidated-href-url').map((f) => f.proven);
    assert.deepStrictEqual(proven(request), [true], 'a traced request value is proven');
    assert.deepStrictEqual(proven("function page(next) { return `<a href=\"${next}\">go</a>`; }"), [false], 'an untraced parameter is a shape match only');
    assert.deepStrictEqual(proven('function page(req, next) { let a = `<a href="${next}">x</a>`; a += `<a href="${req.query.u}">y</a>`; return a; }'), [true], 'a later proven href is not hidden by an unproven one');
    assert.deepStrictEqual(proven('function page(req) { return { body: `<a href="${req.query.u}">y</a>` }; }'), [true], 'the slot itself is traced, whatever wraps the markup');

    const unknownParam = "function page(next) { return '<a href=\"' + next + '\">go</a>'; }";
    assert.ok(analyzeJsTaint(unknownParam, '/app/p2.js').findings.some((f) => f.sink === 'xss'), 'unknown parameter still fires');

    const helperFedByRequest = [
      'function listDirs(root) { return fs.readdirSync(root); }',
      'function page(req) {',
      '  const dirs = listDirs(req.query.dir);',
      "  return dirs.map(function (d) { return '<a href=\"' + d + '\">x</a>'; }).join('');",
      '}',
    ].join('\n');
    assert.ok(analyzeJsTaint(helperFedByRequest, '/app/p3.js').findings.some((f) => f.sink === 'xss'), 'listing keyed by request input still fires');
  });
});
