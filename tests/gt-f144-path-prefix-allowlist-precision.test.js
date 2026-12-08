'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { RULE_ID, analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');
const run = (code, opts = { filePath: 'src/sample.js' }) => analyzePathPrefixAllowlist(code, opts);

describe('GT-F.144 precision hardening (Bugs A, B, C control pairs)', () => {
  it('Bug A (nested try/block scope): try { target = fs.realpathSync(p) } stays quiet; raw/missing-sep/tainted fire', () => {
    const safeTry = run('const fs = require("fs"), path = require("path");\nfunction check(root, p) {\n  const realRoot = fs.realpathSync(root);\n  let target;\n  try { target = fs.realpathSync(p); } catch { return false; }\n  return target === realRoot || target.startsWith(realRoot + path.sep);\n}');
    assert.equal(safeTry.status, 'passed');
    assert.equal(safeTry.unparsed, false);
    assert.deepEqual(safeTry.findings, []);

    const badRawTry = run('const fs = require("fs"), path = require("path");\nfunction check(root, rawInput) {\n  const realRoot = fs.realpathSync(root);\n  let target;\n  try { target = rawInput; } catch { return false; }\n  return target === realRoot || target.startsWith(realRoot + path.sep);\n}');
    assert.equal(badRawTry.findings.length, 1);
    assert.equal(badRawTry.findings[0].ruleId, RULE_ID);
    assert.equal(badRawTry.findings[0].kind, 'unnormalized-path-prefix');

    const badNoSepTry = run('const fs = require("fs");\nfunction check(root, p) {\n  const realRoot = fs.realpathSync(root);\n  let target;\n  try { target = fs.realpathSync(p); } catch { return false; }\n  return target.startsWith(realRoot);\n}');
    assert.equal(badNoSepTry.findings.length, 1);
    assert.equal(badNoSepTry.findings[0].kind, 'sibling-prefix-bypass');

    const badCatchFallback = run('const fs = require("fs"), path = require("path");\nfunction check(root, p, rawInput) {\n  const realRoot = fs.realpathSync(root);\n  let target;\n  try { target = fs.realpathSync(p); } catch { target = rawInput; }\n  return target.startsWith(realRoot + path.sep);\n}');
    assert.equal(badCatchFallback.findings.length, 1);
    assert.equal(badCatchFallback.findings[0].kind, 'unnormalized-path-prefix');

    const badCondNorm = run('const fs = require("fs"), path = require("path");\nfunction check(root, p, rawInput, cond) {\n  const realRoot = fs.realpathSync(root);\n  let target = rawInput;\n  if (cond) { target = fs.realpathSync(p); }\n  return target.startsWith(realRoot + path.sep);\n}');
    assert.equal(badCondNorm.findings.length, 1);
    assert.equal(badCondNorm.findings[0].kind, 'unnormalized-path-prefix');

    const badNestedInvalidate = run('const fs = require("fs"), path = require("path");\nfunction check(root, p, rawInput, cond) {\n  const realRoot = fs.realpathSync(root);\n  let target = fs.realpathSync(p);\n  if (cond) { target = rawInput; }\n  return target.startsWith(realRoot + path.sep);\n}');
    assert.equal(badNestedInvalidate.findings.length, 1);
    assert.equal(badNestedInvalidate.findings[0].kind, 'unnormalized-path-prefix');

    const badCrossFn = run('const fs = require("fs"), path = require("path");\nfunction check(root, p) {\n  const realRoot = fs.realpathSync(root);\n  let target;\n  const neverCalled = () => { target = fs.realpathSync(p); };\n  return target.startsWith(realRoot + path.sep);\n}');
    assert.equal(badCrossFn.findings.length, 1);
    assert.equal(badCrossFn.findings[0].kind, 'unnormalized-path-prefix');

    const badBraceless = run('const fs = require("fs"), path = require("path");\nfunction a(r, p, c) { let t; if (c) t = fs.realpathSync(p); return t.startsWith(r + path.sep); }\nfunction b(r, p, raw, c) { let t; if (c) t = raw; else t = fs.realpathSync(p); return t.startsWith(r + path.sep); }\nfunction d(r, p, c) { let t; c && (t = fs.realpathSync(p)); return t.startsWith(r + path.sep); }\nfunction e(r, p, c) { let t; c ? (t = fs.realpathSync(p)) : null; return t.startsWith(r + path.sep); }');
    assert.deepEqual(badBraceless.findings.map((f) => f.line), [2, 3, 4, 5]);

    const badEmptyCatch = run('const fs = require("fs"), path = require("path");\nfunction check(root, p) {\n  const realRoot = fs.realpathSync(root);\n  let target;\n  try { target = fs.realpathSync(p); } catch {}\n  return target.startsWith(realRoot + path.sep);\n}');
    assert.equal(badEmptyCatch.findings.length, 1);
    assert.equal(badEmptyCatch.findings[0].kind, 'unnormalized-path-prefix');

    const badSwitch = run('const fs = require("fs"), path = require("path");\nfunction check(root, p, raw, mode) {\n  const realRoot = fs.realpathSync(root);\n  let target = raw;\n  switch (mode) { case "safe": target = fs.realpathSync(p); break; }\n  return target.startsWith(realRoot + path.sep);\n}');
    assert.equal(badSwitch.findings.length, 1);
    assert.equal(badSwitch.findings[0].kind, 'unnormalized-path-prefix');

    const safeFinally = run('const fs = require("fs"), path = require("path");\nfunction check(root, p, done) {\n  const realRoot = fs.realpathSync(root);\n  let target;\n  try { target = fs.realpathSync(p); } finally { done(); }\n  return target.startsWith(realRoot + path.sep);\n}');
    assert.equal(safeFinally.status, 'passed');
  });

  it('Bug B (HTTP/URL route classification): pure URL route prefix checks stay quiet', () => {
    const safeRoutes = run([
      'function routeMeta(route) { return route.startsWith("/legal/") || route.startsWith("/compare/") ? 0.3 : 0.7; }',
      'function isApi(page) { return page !== "/api" && !page.startsWith("/api/"); }',
      'function wantsAdmin(next) { return Boolean(next && (next === "/admin" || next.startsWith("/admin/"))); }',
      'function underPrefix(pathname, prefix) { return pathname === prefix || pathname.startsWith(prefix + "/"); }',
      'function hiddenOn(pathname) { return ["/support", "/admin"].some((p) => pathname === p || pathname.startsWith(`${p}/`)); }',
      'function isNextInternal(raw) { let url; try { url = new URL(raw); } catch { return false; } return url.pathname.startsWith("/__nextjs_"); }',
      'class PrefixNormalizer { match(pathname) { return pathname !== this.prefix && !pathname.startsWith(this.prefix + "/"); } }',
    ].join('\n'));
    assert.equal(safeRoutes.status, 'passed');
    assert.equal(safeRoutes.unparsed, false);
    assert.deepEqual(safeRoutes.findings, []);
  });

  it('Bug B (anti-deaf-scanner): specifier, FS path, sibling-prefix, OS-root, and FS-sink route checks MUST fire', () => {
    const badSpec = run('function f(spec) { return spec.startsWith("react/") || spec.startsWith("@scope/"); }');
    assert.equal(badSpec.findings.length, 2);

    const badFs = run([
      'function a(filePath, rootDir) { return filePath.startsWith(rootDir); }',
      'function b(filename, pagesDir) { return filename.startsWith(pagesDir); }',
      'function c(req) { return req.path.startsWith("/public"); }',
      'function d(target) { return target.startsWith("/var/app"); }',
      'function e(pathname) { return pathname.startsWith("/admin"); }',
      'function g(pathname) { return pathname.startsWith("/etc/"); }',
    ].join('\n'));
    assert.deepEqual(badFs.findings.map((f) => f.line), [1, 2, 3, 4, 5, 6]);

    const badRouteWithFsSink = run([
      'const fs = require("fs"), path = require("path");',
      'function serveByPathname(pathname) { if (pathname.startsWith("/public/")) return fs.readFileSync(path.join("/srv/www", pathname)); return null; }',
      'function serveByRoute(route) { if (route.startsWith("/public/")) return fs.readFileSync(path.join("/srv/www", route)); return null; }',
    ].join('\n'));
    assert.deepEqual(badRouteWithFsSink.findings.map((f) => f.line), [2, 3]);
    assert.ok(badRouteWithFsSink.findings.every((f) => f.kind === 'unnormalized-path-prefix'));

    const badUrlNoTrailingSlash = run('function check(raw) { const u = new URL(raw); return u.pathname.startsWith("/admin"); }');
    assert.equal(badUrlNoTrailingSlash.findings.length, 1);
    assert.equal(badUrlNoTrailingSlash.findings[0].kind, 'sibling-prefix-bypass');

    const badClosureAndDestructured = run([
      'const fs = require("fs"); const { join } = require("path");',
      'function serveClosure(pathname) { const isPub = () => pathname.startsWith("/public/"); return isPub() ? fs.readFileSync(pathname) : null; }',
      'function serveJoin(pathname) { if (pathname.startsWith("/public/")) return join("/srv", pathname); return null; }',
      'function serveLocalJoin(route) { const { join: j } = require("node:path"); const ok = () => route.startsWith("/public/"); return ok() ? j("/srv", route) : null; }',
      'function serveDeepCb(pathname) { if (pathname.startsWith("/public/")) Promise.resolve().then(() => setTimeout(() => fs.readFileSync(pathname), 0)); }',
      'function serveObjMethod(pathname) { if (pathname.startsWith("/public/")) return { load: () => fs.readFileSync(pathname) }; return null; }',
    ].join('\n'));
    assert.deepEqual(badClosureAndDestructured.findings.map((f) => f.line), [2, 3, 4, 5, 6]);

    const safeFactorySiblings = run('const fs = require("fs");\nfunction makeApp() { return { load(p) { return fs.readFileSync(p); }, isApi(pathname) { return pathname.startsWith("/api/"); } }; }');
    assert.equal(safeFactorySiblings.status, 'passed');

    const badEsmJoin = run('import { join } from "node:path";\nexport function serve(route) { if (route.startsWith("/public/")) return join("/srv", route); return null; }');
    assert.equal(badEsmJoin.findings.length, 1);
    assert.equal(badEsmJoin.findings[0].line, 2);

    const safeArrayJoin = run('function isApi(pathname) { const tag = ["a", "b"].join("/"); return tag && pathname.startsWith("/api/"); }');
    assert.equal(safeArrayJoin.status, 'passed');
  });

  it('Bug C (TypeScript enum & parameter properties): transform fallback maps exact original lines and fails closed', () => {
    const singleLineEnum = run([
      'export enum Mode { Fast = "fast", Safe = "safe" }',
      'export function allow(spec: string): boolean {',
      '  return spec.startsWith("react/");',
      '}',
    ].join('\n'), { filePath: 'src/enum-single.ts' });
    assert.equal(singleLineEnum.unparsed, false);
    assert.equal(singleLineEnum.findings.length, 1);
    assert.equal(singleLineEnum.findings[0].ruleId, RULE_ID);
    assert.equal(singleLineEnum.findings[0].line, 3);

    const multiLineEnum = run([
      'export enum Mode {',
      '  Fast = "fast",',
      '  Safe = "safe",',
      '}',
      'export function allow(spec: string): boolean {',
      '  return spec.startsWith("react/");',
      '}',
    ].join('\n'), { filePath: 'src/enum-multi.ts' });
    assert.equal(multiLineEnum.unparsed, false);
    assert.equal(multiLineEnum.findings.length, 1);
    assert.equal(multiLineEnum.findings[0].line, 6);

    const paramProp = run([
      'export class Loader {',
      '  constructor(public readonly rootDir: string) {}',
      '  allow(spec: string): boolean {',
      '    return spec.startsWith("react/");',
      '  }',
      '}',
    ].join('\n'), { filePath: 'src/param-prop.ts' });
    assert.equal(paramProp.unparsed, false);
    assert.equal(paramProp.findings.length, 1);
    assert.equal(paramProp.findings[0].line, 4);

    const tsEnumClean = run([
      'import path from "node:path";',
      'export enum Mode { Fast = "fast", Safe = "safe" }',
      'export class Loader { constructor(public readonly rootDir: string) {} allow(userPath: string): boolean { const r = path.resolve(this.rootDir, userPath); return r.startsWith(path.resolve(this.rootDir) + path.sep); } }',
    ].join('\n'), { filePath: 'src/loader.ts' });
    assert.equal(tsEnumClean.unparsed, false);
    assert.equal(tsEnumClean.status, 'passed');
    assert.deepEqual(tsEnumClean.findings, []);

    const tsBroken = run('export enum Broken { A = ', { filePath: 'src/broken.ts' });
    assert.equal(tsBroken.unparsed, true);
    assert.equal(tsBroken.status, 'not_checked');
    assert.equal(tsBroken.reason, 'parse_error');
  });

  it('Trailing-sep literals, templates, path.join, and non-FS-sink relPath classification (control pairs)', () => {
    const safeRel = run([
      'function classifyDomain(relPath) { if (relPath.startsWith("app/admin/")) return "app/admin"; if (relPath.startsWith("app/legal/")) return "app/legal"; return "other"; }',
      'const isTestFile = (rel) => rel.startsWith("tests/");',
      'function nearest(members, rel) { return members.find((m) => rel === m.rel || rel.startsWith(m.rel + "/")) || null; }',
      'function underPath(rel, q) { return rel === q || rel.startsWith(`${q}/`); }',
    ].join('\n'));
    assert.equal(safeRel.status, 'passed'); assert.deepEqual(safeRel.findings, []);

    const badRel = run([
      'const fs = require("fs"), path = require("path");',
      'function a(relPath) { return relPath.startsWith("/app/admin"); }',
      'function b(relPath) { if (relPath.startsWith("app/admin/")) return fs.readFileSync(path.join("/srv", relPath)); return null; }',
      'function c(rel) { return rel.startsWith("/etc/"); }',
      'function d(rel) { return rel.startsWith("@scope/"); }',
    ].join('\n'));
    assert.deepEqual(badRel.findings.map((f) => f.line), [2, 3, 4, 5]);

    const safeTplAndJoin = run('const path = require("path");\nfunction ok(rootDir, u) { const resolved = path.resolve(rootDir, u), entry = path.join(rootDir, u); return resolved.startsWith(`${rootDir}${path.sep}`) && resolved.startsWith(`${rootDir}/`) && resolved.startsWith(rootDir + "/sub/") && resolved.startsWith(path.join(rootDir, path.sep)) && entry.startsWith(rootDir + path.sep); }');
    assert.equal(safeTplAndJoin.status, 'passed');

    const badTplAndJoin = run([
      'const path = require("path");',
      'function a(rootDir, u) { const resolved = path.resolve(rootDir, u); return resolved.startsWith(`${rootDir}`); }',
      'function b(rootDir, u) { const resolved = path.resolve(rootDir, u); return resolved.startsWith(rootDir + "/sub"); }',
      'function c(rootDir, u) { const entry = path.join(rootDir, u); return entry.startsWith(rootDir); }',
      'function d(uri, allowed) { const parsedUri = new URL(uri), parsedAllowed = new URL(allowed); return parsedUri.href.startsWith(parsedAllowed.href); }',
    ].join('\n'));
    assert.deepEqual(badTplAndJoin.findings.map((f) => f.line), [2, 3, 4, 5]);
    assert.ok(badTplAndJoin.findings.every((f) => f.kind === 'sibling-prefix-bypass'));
  });

  it('Conditional, if-guarded, and nullable sep-terminated prefix bindings (control pairs)', () => {
    const safeGuards = run([
      'const path = require("path"), fs = require("fs");',
      'function ifStmt(root, u) { let p = path.resolve(root); if (!p.endsWith(path.sep)) p += path.sep; return path.resolve(root, u).startsWith(p); }',
      'function ifBlock(root, u) { let p = path.resolve(root); if (!p.endsWith("/")) { p = `${p}/`; } return path.resolve(root, u).startsWith(p); }',
      'function nullableOr(root, u) { const r = root ? fs.realpathSync(root) : null; const p = r ? (r.endsWith(path.sep) ? r : r + path.sep) : null; const d = fs.realpathSync(u); if (!p || d === r || !d.startsWith(p)) return false; return true; }',
      'function nullableAnd(root, u) { const p = root ? root + path.sep : null; return Boolean(p && path.resolve(root, u).startsWith(p)); }',
      'function earlyExit(root, u) { const p = root ? root + path.sep : null; if (!p) return false; return path.resolve(root, u).startsWith(p); }',
      'function mcpUrl(req, cfg) { const r = typeof req === "string" ? new URL(req) : new URL(req.href); const c = typeof cfg === "string" ? new URL(cfg) : new URL(cfg.href); const rp = r.pathname.endsWith("/") ? r.pathname : r.pathname + "/"; const cp = c.pathname.endsWith("/") ? c.pathname : c.pathname + "/"; return rp.startsWith(cp); }',
    ].join('\n'));
    assert.equal(safeGuards.status, 'passed'); assert.deepEqual(safeGuards.findings, []);

    const badGuards = run([
      'const path = require("path");',
      'function halfSafe(root, u, cond) { const p = cond ? root + path.sep : root; return path.resolve(root, u).startsWith(p); }',
      'function unguardedNullable(root, u, cond) { const p = cond ? root + path.sep : null; return path.resolve(root, u).startsWith(p); }',
      'function invertedIf(root, u) { let p = path.resolve(root); if (p.endsWith(path.sep)) p += path.sep; return path.resolve(root, u).startsWith(p); }',
      'function arbitraryIf(root, u, cond) { let p = path.resolve(root); if (cond) p += path.sep; return path.resolve(root, u).startsWith(p); }',
      'function wrongTarget(root, other, u) { let p = path.resolve(root); if (!other.endsWith(path.sep)) p += path.sep; return path.resolve(root, u).startsWith(p); }',
    ].join('\n'));
    assert.deepEqual(badGuards.findings.map((f) => f.line), [2, 3, 4, 5, 6]);
    assert.ok(badGuards.findings.every((f) => f.kind === 'sibling-prefix-bypass'));
  });

  it('Same-file private helper proof, local norm wrapper, and prefix-strip idiom (control pairs)', () => {
    const safePrivate = run([
      'const fs = require("fs"), path = require("path");',
      'const norm = (p) => String(p).split(path.sep).join("/");',
      'const isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);',
      'function openDir(d) { return d ? { ok: true, realPath: fs.realpathSync(d) } : { ok: false }; }',
      'function safeRead(realRoot, rootPrefix, filePath) { const realFile = fs.realpathSync(filePath); if (!realFile.startsWith(rootPrefix)) return null; return realFile; }',
      'function runAll(root, file, rawTarget) { const sub = openDir(file), realRoot = fs.realpathSync(root), rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`, rel = norm(path.relative(root, file)), stripped = rawTarget.startsWith("b/") ? rawTarget.slice(2) : rawTarget; return isContained(realRoot, sub.realPath) && safeRead(realRoot, rootPrefix, file) && rel.startsWith("src/") && stripped; }',
    ].join('\n'));
    assert.equal(safePrivate.status, 'passed'); assert.deepEqual(safePrivate.findings, []);

    const badMixed = run('const fs = require("fs"), path = require("path");\nconst isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);\nfunction ok(r, f) { return isContained(fs.realpathSync(r), fs.realpathSync(f)); }\nfunction bad(r, raw) { return isContained(fs.realpathSync(r), raw); }');
    assert.equal(badMixed.findings.length, 1); assert.equal(badMixed.findings[0].kind, 'unnormalized-path-prefix');

    const badExported = run('const fs = require("fs"), path = require("path");\nconst isContained = (root, target) => target === root || target.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);\nfunction ok(r, f) { return isContained(fs.realpathSync(r), fs.realpathSync(f)); }\nmodule.exports = { isContained, ok };');
    assert.equal(badExported.findings.length, 1); assert.equal(badExported.findings[0].kind, 'unnormalized-path-prefix');

    const badCondCaller = run('const path = require("path");\nconst isContained = (root, target) => target === root || target.startsWith(root + path.sep);\nfunction f(root, u, cond) { let t; cond && (t = path.resolve(root, u)); return isContained(root, t); }');
    assert.equal(badCondCaller.findings.length, 1); assert.equal(badCondCaller.findings[0].kind, 'unnormalized-path-prefix');

    const badStripAndSep = run('const fs = require("fs");\nfunction safeRead(realRoot, rootPrefix, f) { const r = fs.realpathSync(f); return r.startsWith(rootPrefix); }\nfunction callBad(root, f) { const rr = fs.realpathSync(root); return safeRead(rr, rr, f); }\nfunction stripNoSep(filePath, baseDir) { return filePath.startsWith(baseDir) ? filePath.slice(baseDir.length) : filePath; }');
    assert.deepEqual(badStripAndSep.findings.map((f) => f.line), [2, 4]);
    assert.deepEqual(badStripAndSep.findings.map((f) => f.kind), ['sibling-prefix-bypass', 'unnormalized-path-prefix']);
  });

  it('Audit R2 soundness guards: nullable mismatch, branch/nested reassign, returned-props CFG, defaults, shadowing, 2-arg endsWith, member mutation', () => {
    const cases = [
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u, c) { const p = c ? r + path.sep : ""; if (p === null) return false; return path.resolve(r, u).startsWith(p); }'],
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u, c) { const p = c ? r + path.sep : ""; return p !== null && path.resolve(r, u).startsWith(p); }'],
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u, c1, c2) { let p = c1 ? r + path.sep : null; if (p) { p = c2 ? r + path.sep : null; return path.resolve(r, u).startsWith(p); } return false; }'],
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u, c1, c2) { let p = c1 ? r + path.sep : null; if (!p) return false; if (c2) { p = null; } return path.resolve(r, u).startsWith(p); }'],
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u, c1) { let p = c1 ? r + path.sep : null; return p && (p = null, path.resolve(r, u).startsWith(p)); }'],
      ['unnormalized-path-prefix', 'const fs = require("fs"), path = require("path"); function od(d, c) { let p = d; if (c) { p = fs.realpathSync(d); } return { realPath: p }; } const isC = (r, target) => target === r || target.startsWith(r + path.sep); function g(r, d, c) { return isC(fs.realpathSync(r), od(d, c).realPath); }'],
      ['unnormalized-path-prefix', 'const fs = require("fs"), path = require("path"); function od(d, c, raw) { if (c) return raw; return { realPath: fs.realpathSync(d) }; } const isC = (r, target) => target === r || target.startsWith(r + path.sep); function g(r, d, c, raw) { return isC(fs.realpathSync(r), od(d, c, raw).realPath); }'],
      ['unnormalized-path-prefix', 'const fs = require("fs"), path = require("path"); function od(d, raw) { return { ...raw, realPath: fs.realpathSync(d) }; } const isC = (r, target) => target === r || target.startsWith(r + path.sep); function g(r, d, raw) { return isC(fs.realpathSync(r), od(d, raw).realPath); }'],
      ['unnormalized-path-prefix', 'const fs = require("fs"), path = require("path"); function od(d, sfx) { let p = fs.realpathSync(d); p += sfx; return { realPath: p }; } const isC = (r, target) => target === r || target.startsWith(r + path.sep); function g(r, d, sfx) { return isC(fs.realpathSync(r), od(d, sfx).realPath); }'],
      ['unnormalized-path-prefix', 'const fs = require("fs"), path = require("path"); function od(d, raw) { const p = fs.realpathSync(d); { const p = raw; return { realPath: p }; } } const isC = (r, target) => target === r || target.startsWith(r + path.sep); function g(r, d, raw) { return isC(fs.realpathSync(r), od(d, raw).realPath); }'],
      ['sibling-prefix-bypass', 'const fs = require("fs"), path = require("path"); function chk(r, u, rootPrefix = r) { const real = fs.realpathSync(u); return Boolean(rootPrefix && real.startsWith(rootPrefix)); } function g(r, u) { return chk(r, u) && chk(r, u, r + path.sep); }'],
      ['unnormalized-path-prefix', 'const path = require("path"); function chk(r, target) { return target.startsWith(r + path.sep); } function other(r, u) { const chk = (a, b) => a === b; return chk(path.resolve(r), path.resolve(r, u)); }'],
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u) { const p = r.endsWith("/", 1) ? r : r + "/"; return path.resolve(r, u).startsWith(p); }'],
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u) { let p = path.resolve(r); if (!p.endsWith("/", 1)) p += "/"; return path.resolve(r, u).startsWith(p); }'],
      ['sibling-prefix-bypass', 'const path = require("path"); function f(r, u, c1, c2) { let p = r; if (c1) { if (!p.endsWith(path.sep)) p += path.sep; if (c2) { p = r; } return path.resolve(r, u).startsWith(p); } return false; }'],
      ['unnormalized-path-prefix', 'const fs = require("fs"), path = require("path"); function od(d) { return { realPath: fs.realpathSync(d) }; } const isC = (r, target) => target === r || target.startsWith(r + path.sep); function g(r, d, raw) { const res = od(d); res.realPath = raw; return isC(fs.realpathSync(r), res.realPath); }'],
    ];
    for (const [kind, code] of cases) {
      const res = run(code);
      assert.equal(res.findings.length, 1, `expected 1 finding for: ${code}`);
      assert.equal(res.findings[0].kind, kind, `expected ${kind} for: ${code}`);
    }
  });
});
