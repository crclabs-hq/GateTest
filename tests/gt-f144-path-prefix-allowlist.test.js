'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { RULE_ID, analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

describe('GT-F.144 AST path-prefix allow-list bypass analyzer', () => {
  it('POSITIVE: fires on unnormalized import specifier allow-list (JS + TS)', () => {
    const js = [
      'function isAllowedImport(spec) {',
      '  return spec.startsWith("react/") || spec.startsWith("@scope/");',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(js, { filePath: 'src/compile-imports.js' });
    assert.strictEqual(res.status, 'warning');
    assert.strictEqual(res.checked, true);
    assert.strictEqual(res.unparsed, false);
    assert.strictEqual(res.findings.length, 2);
    assert.ok(res.findings.every((f) => f.ruleId === RULE_ID && f.severity === 'warning' && f.advisory === true));
    assert.strictEqual(res.findings[0].kind, 'unnormalized-path-prefix');

    const ts = 'export function allowSpec(spec: string): boolean { return spec.startsWith("react/"); }';
    const tsRes = analyzePathPrefixAllowlist(ts, { filePath: 'src/compile-imports.ts' });
    assert.strictEqual(tsRes.unparsed, false);
    assert.strictEqual(tsRes.findings.length, 1);
    assert.strictEqual(tsRes.findings[0].ruleId, RULE_ID);
  });

  it('POSITIVE: fires on unnormalized filePath.startsWith(baseDir) and unnormalized sep check', () => {
    const code = [
      'function serve(filePath, baseDir) {',
      '  if (filePath.startsWith(baseDir)) return filePath;',
      '  if (filePath.startsWith(baseDir + path.sep)) return filePath;',
      '  return null;',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(code, { filePath: 'src/serve.js' });
    assert.strictEqual(res.unparsed, false);
    assert.strictEqual(res.findings.length, 2);
    assert.deepStrictEqual(res.findings.map((f) => f.line), [2, 3]);
    assert.ok(res.findings.every((f) => f.kind === 'unnormalized-path-prefix'));
  });

  it('POSITIVE: fires on sibling-prefix bypass when normalized path lacks trailing separator', () => {
    const code = [
      'const path = require("path");',
      'function readSafe(rootDir, userPath) {',
      '  const resolved = path.resolve(rootDir, userPath);',
      '  if (resolved.startsWith(rootDir)) return resolved;',
      '  throw new Error("denied");',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(code, { filePath: 'src/read-safe.js' });
    assert.strictEqual(res.unparsed, false);
    assert.strictEqual(res.findings.length, 1);
    assert.strictEqual(res.findings[0].ruleId, RULE_ID);
    assert.strictEqual(res.findings[0].kind, 'sibling-prefix-bypass');
    assert.strictEqual(res.findings[0].line, 4);
  });

  it('POSITIVE: fires on ALLOWED.some(p => importSpec.startsWith(p)) and for..of allow-list', () => {
    const code = [
      'const ALLOWED = ["react/", "@kit/"];',
      'function checkSome(importSpec) {',
      '  return ALLOWED.some((p) => importSpec.startsWith(p));',
      '}',
      'function checkLoop(spec) {',
      '  for (const prefix of ALLOWED) {',
      '    if (spec.startsWith(prefix)) return true;',
      '  }',
      '  return false;',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(code, { filePath: 'src/allow.js' });
    assert.strictEqual(res.unparsed, false);
    assert.strictEqual(res.findings.length, 2);
    assert.deepStrictEqual(res.findings.map((f) => f.line), [3, 7]);
  });

  it('QUIET: path.resolve / fs.realpathSync with === base || startsWith(base + path.sep)', () => {
    const code = [
      'const fs = require("fs");',
      'const path = require("path");',
      'function safeResolve(rootDir, input) {',
      '  const base = path.resolve(rootDir);',
      '  const resolved = path.resolve(base, input);',
      '  if (resolved === base || resolved.startsWith(base + path.sep)) return resolved;',
      '  return null;',
      '}',
      'function safeReal(rootDir, input) {',
      '  const base = fs.realpathSync(rootDir);',
      '  const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;',
      '  const realPath = fs.realpathSync(input);',
      '  return realPath === base || realPath.startsWith(prefix);',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(code, { filePath: 'src/safe-resolve.js' });
    assert.strictEqual(res.status, 'passed');
    assert.strictEqual(res.unparsed, false);
    assert.deepStrictEqual(res.findings, []);
  });

  it('QUIET: path.relative(base, target) with !rel.startsWith("..") && !path.isAbsolute(rel)', () => {
    const code = [
      'const path = require("path");',
      'function within(base, target) {',
      '  const rel = path.relative(base, target);',
      '  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(code, { filePath: 'src/relative-guard.js' });
    assert.strictEqual(res.status, 'passed');
    assert.deepStrictEqual(res.findings, []);
  });

  it('QUIET: parsed/validated module specifier rejecting traversal, backslash, null, and schemes', () => {
    const code = [
      'const path = require("path");',
      'const ALLOWED = ["react/", "@kit/"];',
      'function safeAllowImport(spec) {',
      '  if (spec.includes("\\0") || spec.includes("\\\\") || spec.startsWith("file:")) return false;',
      '  if (path.isAbsolute(spec) || spec.split("/").includes("..")) return false;',
      '  return ALLOWED.some((p) => spec.startsWith(p));',
      '}',
      'function safeParsedUrl(raw) {',
      '  const parsed = new URL(raw, "https://example.invalid");',
      '  return parsed.pathname.startsWith("/api/");',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(code, { filePath: 'src/safe-import.js' });
    assert.strictEqual(res.status, 'passed');
    assert.deepStrictEqual(res.findings, []);
  });

  it('QUIET: ordinary non-path string prefix checks', () => {
    const code = [
      'function parseMeta(authHeader, line, cmd, url) {',
      '  const bearer = authHeader.startsWith("Bearer ");',
      '  const comment = line.startsWith("#");',
      '  const flag = cmd.startsWith("--");',
      '  const https = url.startsWith("https://");',
      '  return bearer || comment || flag || https;',
      '}',
    ].join('\n');
    const res = analyzePathPrefixAllowlist(code, { filePath: 'src/non-path.js' });
    assert.strictEqual(res.status, 'passed');
    assert.deepStrictEqual(res.findings, []);
  });

  it('HONESTY: syntactically invalid JS and unsupported dialects return not_checked (never silent passed)', () => {
    const bad = analyzePathPrefixAllowlist('function broken( { return spec.startsWith("react/");', { filePath: 'src/broken.js' });
    assert.strictEqual(bad.status, 'not_checked');
    assert.strictEqual(bad.checked, false);
    assert.strictEqual(bad.unparsed, true);
    assert.strictEqual(bad.reason, 'parse_error');
    assert.deepStrictEqual(bad.findings, []);

    const jsx = analyzePathPrefixAllowlist('export const C = () => <div />;', { filePath: 'src/comp.tsx' });
    assert.strictEqual(jsx.status, 'not_checked');
    assert.strictEqual(jsx.unparsed, true);
    assert.strictEqual(jsx.reason, 'parser_unavailable');

    const nonStr = analyzePathPrefixAllowlist(null);
    assert.strictEqual(nonStr.status, 'not_checked');
    assert.strictEqual(nonStr.unparsed, true);
  });

  it('REAL-REPO SMOKE: scans all src/core/*.js with zero unparsed files and structured advisory findings', () => {
    const coreDir = path.resolve(__dirname, '../src/core');
    const files = fs.readdirSync(coreDir).filter((f) => f.endsWith('.js')).sort();
    let scannedFiles = 0;
    let unparsedFiles = 0;
    const allFindings = [];
    for (const file of files) {
      const full = path.join(coreDir, file);
      const res = analyzePathPrefixAllowlist(fs.readFileSync(full, 'utf8'), { filePath: full });
      scannedFiles += 1;
      if (res.unparsed) unparsedFiles += 1;
      for (const f of res.findings) allFindings.push({ file, ...f });
    }
    assert.ok(scannedFiles >= 100, `expected >= 100 core files, got ${scannedFiles}`);
    assert.strictEqual(unparsedFiles, 0, 'expected 0 unparsed JS files in src/core');
    assert.ok(allFindings.every((f) => f.ruleId === RULE_ID && f.severity === 'warning' && f.advisory === true && f.line >= 1));
  });
});
