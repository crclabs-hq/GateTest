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
});
