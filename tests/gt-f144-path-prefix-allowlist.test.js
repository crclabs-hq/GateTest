'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { RULE_ID, analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');
const run = (code, opts = { filePath: 'src/sample.js' }) => analyzePathPrefixAllowlist(code, opts);

describe('GT-F.144 AST path-prefix allow-list bypass analyzer', () => {
  it('POSITIVE: fires on unnormalized import specifier allow-list (JS + TS)', () => {
    const res = run('function isAllowedImport(spec) {\n  return spec.startsWith("react/") || spec.startsWith("@scope/");\n}', { filePath: 'src/compile-imports.js' });
    assert.strictEqual(res.status, 'warning'); assert.strictEqual(res.checked, true); assert.strictEqual(res.unparsed, false);
    assert.strictEqual(res.findings.length, 2); assert.strictEqual(res.findings[0].kind, 'unnormalized-path-prefix');
    assert.ok(res.findings.every((f) => f.ruleId === RULE_ID && f.severity === 'warning' && f.advisory === true));
    const tsRes = run('export function allowSpec(spec: string): boolean { return spec.startsWith("react/"); }', { filePath: 'src/compile-imports.ts' });
    assert.strictEqual(tsRes.unparsed, false); assert.strictEqual(tsRes.findings.length, 1); assert.strictEqual(tsRes.findings[0].ruleId, RULE_ID);
  });

  it('POSITIVE: fires on unnormalized filePath.startsWith(baseDir) and unnormalized sep check', () => {
    const res = run('function serve(filePath, baseDir) {\n  if (filePath.startsWith(baseDir)) return filePath;\n  if (filePath.startsWith(baseDir + path.sep)) return filePath;\n  return null;\n}');
    assert.strictEqual(res.unparsed, false); assert.deepStrictEqual(res.findings.map((f) => f.line), [2, 3]);
    assert.ok(res.findings.every((f) => f.kind === 'unnormalized-path-prefix'));
  });

  it('POSITIVE: fires on sibling-prefix bypass when normalized path lacks trailing separator', () => {
    const res = run('const path = require("path");\nfunction readSafe(rootDir, userPath) {\n  const resolved = path.resolve(rootDir, userPath);\n  if (resolved.startsWith(rootDir)) return resolved;\n  throw new Error("denied");\n}');
    assert.strictEqual(res.unparsed, false); assert.strictEqual(res.findings.length, 1);
    assert.strictEqual(res.findings[0].ruleId, RULE_ID); assert.strictEqual(res.findings[0].kind, 'sibling-prefix-bypass'); assert.strictEqual(res.findings[0].line, 4);
  });

  it('POSITIVE: fires on ALLOWED.some(p => importSpec.startsWith(p)) and for..of allow-list', () => {
    const res = run('const ALLOWED = ["react/", "@kit/"];\nfunction checkSome(importSpec) {\n  return ALLOWED.some((p) => importSpec.startsWith(p));\n}\nfunction checkLoop(spec) {\n  for (const prefix of ALLOWED) {\n    if (spec.startsWith(prefix)) return true;\n  }\n  return false;\n}');
    assert.strictEqual(res.unparsed, false); assert.deepStrictEqual(res.findings.map((f) => f.line), [3, 7]);
  });

  it('QUIET: path.resolve, fs.realpathSync, path.relative, validated specifiers, URL, and non-path prefixes', () => {
    const r1 = run('const fs = require("fs"), path = require("path");\nfunction a(rootDir, input) { const base = path.resolve(rootDir), resolved = path.resolve(base, input); return resolved === base || resolved.startsWith(base + path.sep) ? resolved : null; }\nfunction b(rootDir, input) { const base = fs.realpathSync(rootDir), prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`, realPath = fs.realpathSync(input); return realPath === base || realPath.startsWith(prefix); }');
    assert.strictEqual(r1.status, 'passed'); assert.strictEqual(r1.unparsed, false); assert.deepStrictEqual(r1.findings, []);
    const r2 = run('const path = require("path");\nfunction within(base, target) { const rel = path.relative(base, target); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); }');
    assert.strictEqual(r2.status, 'passed');
    const r3 = run('const path = require("path"), ALLOWED = ["react/", "@kit/"];\nfunction ok(spec) { if (spec.includes("\\0") || spec.includes("\\\\") || spec.startsWith("file:")) return false; if (path.isAbsolute(spec) || spec.split("/").includes("..")) return false; return ALLOWED.some((p) => spec.startsWith(p)); }\nfunction u(raw) { return new URL(raw, "https://example.invalid").pathname.startsWith("/api/"); }\nfunction m(a, l, c, url) { return a.startsWith("Bearer ") || l.startsWith("#") || c.startsWith("--") || url.startsWith("https://"); }');
    assert.strictEqual(r3.status, 'passed');
  });

  it('BLOCKING #1: options=null does not crash; explicit null acorn/stripTypeScriptTypes return not_checked', () => {
    const nullOpts = analyzePathPrefixAllowlist('function f(spec) { return spec.startsWith("react/"); }', null);
    assert.strictEqual(nullOpts.status, 'warning'); assert.strictEqual(nullOpts.findings.length, 1);
    const noAcorn = analyzePathPrefixAllowlist('const x = 1;', { acorn: null });
    assert.strictEqual(noAcorn.status, 'not_checked'); assert.strictEqual(noAcorn.reason, 'parser_unavailable');
    const noStrip = analyzePathPrefixAllowlist('const x: string = "a";', { filePath: 'a.ts', stripTypeScriptTypes: null });
    assert.strictEqual(noStrip.status, 'not_checked'); assert.strictEqual(noStrip.reason, 'parser_unavailable');
  });

  it('BLOCKING #2: array iterator sepSafe requires proven trailing separator (control pair)', () => {
    const pos = run('const path = require("path"), ALLOWED = ["/var/data"];\nfunction f(u) { const resolved = path.resolve(u); return ALLOWED.some((p) => resolved.startsWith(p)); }');
    assert.strictEqual(pos.findings.length, 1); assert.strictEqual(pos.findings[0].kind, 'sibling-prefix-bypass');
    const neg = run('const path = require("path"), ALLOWED = ["/var/data/"];\nfunction f(u) { const resolved = path.resolve(u); return ALLOWED.some((p) => resolved.startsWith(p)); }');
    assert.strictEqual(neg.status, 'passed');
  });

  it('BLOCKING #3: startsWith("..") does NOT satisfy dotDotGuarded (control pair)', () => {
    const pos = run('function bad(spec) { if (spec.startsWith("..") || spec.startsWith("/")) return false; return spec.startsWith("react/"); }');
    assert.strictEqual(pos.findings.length, 1); assert.strictEqual(pos.findings[0].kind, 'unnormalized-path-prefix');
    const neg = run('function good(spec) { if (spec.includes("..") || spec.startsWith("/")) return false; return spec.startsWith("react/"); }');
    assert.strictEqual(neg.status, 'passed');
  });

  it('BLOCKING #4: ternary checks returning null fire; prefix-prepend idiom stays quiet', () => {
    const pos1 = run('const path = require("path");\nfunction f(rootDir, u) { const resolved = path.resolve(rootDir, u); return resolved.startsWith(rootDir) ? resolved : null; }');
    assert.strictEqual(pos1.findings.length, 1); assert.strictEqual(pos1.findings[0].kind, 'sibling-prefix-bypass');
    const pos2 = run('function f(filePath, baseDir) { return filePath.startsWith(baseDir) ? filePath : null; }');
    assert.strictEqual(pos2.findings.length, 1); assert.strictEqual(pos2.findings[0].kind, 'unnormalized-path-prefix');
    const neg = run('function ensure(filePath, baseDir) { return filePath.startsWith(baseDir) ? filePath : baseDir + filePath; }');
    assert.strictEqual(neg.status, 'passed');
  });

  it('BLOCKING #5: inline path.resolve().startsWith() and ordinary var names p/full/abs (control pair)', () => {
    const posInline = run('const path = require("path");\nfunction f(rootDir, u) { return path.resolve(rootDir, u).startsWith(rootDir); }');
    assert.strictEqual(posInline.findings.length, 1); assert.strictEqual(posInline.findings[0].kind, 'sibling-prefix-bypass');
    const negInline = run('const path = require("path");\nfunction f(rootDir, u) { return path.resolve(rootDir, u).startsWith(rootDir + path.sep); }');
    assert.strictEqual(negInline.status, 'passed');
    const posVars = run('const path = require("path");\nfunction f(a, b, rootDir) { const abs = path.resolve(a), p = path.resolve(abs, b), full = path.resolve(rootDir, b); return p.startsWith(abs) && full.startsWith(rootDir); }');
    assert.strictEqual(posVars.findings.length, 2); assert.ok(posVars.findings.every((f) => f.kind === 'sibling-prefix-bypass'));
    const negVars = run('const path = require("path");\nfunction f(a, b) { const abs = path.resolve(a), p = path.resolve(abs, b); return p.startsWith(abs + path.sep); }');
    assert.strictEqual(negVars.status, 'passed');
  });

  it('SECONDARY: no /^real/ bypass, ternary polarity, ESM/destructured path imports, and reassignment invalidation', () => {
    const realName = run('const path = require("path");\nfunction f(realPath, base) { return realPath === base || realPath.startsWith(base + path.sep); }');
    assert.strictEqual(realName.findings.length, 1); assert.strictEqual(realName.findings[0].kind, 'unnormalized-path-prefix');
    const inv1 = run('const path = require("path");\nfunction f(base, u) { const prefix = base.endsWith(path.sep) ? base + path.sep : base, r = path.resolve(base, u); return r.startsWith(prefix); }');
    const inv2 = run('const path = require("path");\nfunction f(base, u) { const prefix = !base.endsWith(path.sep) ? base : base + path.sep, r = path.resolve(base, u); return r.startsWith(prefix); }');
    const okNeg = run('const path = require("path");\nfunction f(base, u) { const prefix = !base.endsWith(path.sep) ? base + path.sep : base, r = path.resolve(base, u); return r.startsWith(prefix); }');
    assert.strictEqual(inv1.findings[0].kind, 'sibling-prefix-bypass'); assert.strictEqual(inv2.findings[0].kind, 'sibling-prefix-bypass'); assert.strictEqual(okNeg.status, 'passed');
    const esmBad = run('import { resolve } from "node:path";\nexport function f(rootDir, u) { const p = resolve(rootDir, u); return p.startsWith(rootDir); }');
    const esmOk = run('import { resolve, relative, isAbsolute, sep } from "node:path";\nexport function f(rootDir, u) { const p = resolve(rootDir, u), r = relative(rootDir, u); return p.startsWith(rootDir + sep) && !r.startsWith("..") && !isAbsolute(r); }');
    const cjsBad = run('const { resolve } = require("path");\nfunction f(rootDir, u) { return resolve(rootDir, u).startsWith(rootDir); }');
    assert.strictEqual(esmBad.findings[0].kind, 'sibling-prefix-bypass'); assert.strictEqual(esmOk.status, 'passed'); assert.strictEqual(cjsBad.findings[0].kind, 'sibling-prefix-bypass');
    const rNorm = run('const path = require("path");\nfunction f(rootDir, u, raw) { let t = path.resolve(rootDir, u); t = raw; return t.startsWith(rootDir + path.sep); }');
    const rSep = run('const path = require("path");\nfunction f(rootDir, u) { let prefix = rootDir + path.sep; prefix = rootDir; const r = path.resolve(rootDir, u); return r.startsWith(prefix); }');
    const rOk = run('const path = require("path");\nfunction f(rootDir, u, v) { let t = path.resolve(rootDir, u); t = path.resolve(rootDir, v); return t.startsWith(rootDir + path.sep); }');
    assert.strictEqual(rNorm.findings[0].kind, 'unnormalized-path-prefix'); assert.strictEqual(rSep.findings[0].kind, 'sibling-prefix-bypass'); assert.strictEqual(rOk.status, 'passed');
  });

  it('HONESTY & REAL-REPO SMOKE: invalid/JSX/non-string return not_checked; all src/core/*.js parse cleanly', () => {
    const bad = run('function broken( { return spec.startsWith("react/");', { filePath: 'src/broken.js' });
    assert.strictEqual(bad.status, 'not_checked'); assert.strictEqual(bad.reason, 'parse_error');
    const jsx = run('export const C = () => <div />;', { filePath: 'src/comp.tsx' });
    assert.strictEqual(jsx.status, 'not_checked'); assert.strictEqual(jsx.reason, 'parser_unavailable');
    assert.strictEqual(analyzePathPrefixAllowlist(null).status, 'not_checked');
    const coreDir = path.resolve(__dirname, '../src/core');
    const files = fs.readdirSync(coreDir).filter((f) => f.endsWith('.js')).sort();
    let unparsed = 0; const findings = [];
    for (const f of files) {
      const r = analyzePathPrefixAllowlist(fs.readFileSync(path.join(coreDir, f), 'utf8'), { filePath: path.join(coreDir, f) });
      if (r.unparsed) unparsed += 1;
      for (const hit of r.findings) findings.push(hit);
    }
    assert.ok(files.length >= 100); assert.strictEqual(unparsed, 0);
    assert.ok(findings.every((f) => f.ruleId === RULE_ID && f.severity === 'warning' && f.advisory === true && f.line >= 1));
  });
});
