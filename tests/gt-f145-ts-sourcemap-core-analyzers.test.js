'use strict';

/**
 * Control-pair regression tests for GT-F.145 Wave B:
 * Canonical `src/core/ts-strip-sourcemap.js` wired into the 4 core AST security analyzers:
 *   1. `src/core/ast-cookie-security.js`
 *   2. `src/core/ast-crypto-keys.js`
 *   3. `src/core/ast-secret-literals.js`
 *   4. `src/core/ast-tls-parse.js` (consumed by `src/core/ast-tls-bypass.js`)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const { analyzeJsCookieSecurity } = require('../src/core/ast-cookie-security');
const { analyzeJsCryptoKeys } = require('../src/core/ast-crypto-keys');
const { extractAstSecretContext } = require('../src/core/ast-secret-literals');
const { parseProgram: parseTlsProgram } = require('../src/core/ast-tls-parse');
const { analyzeJsTlsBypasses } = require('../src/core/ast-tls-bypass');
const SecretRotationModule = require('../src/modules/secret-rotation');

const TS_PRELUDE = [
  'enum DeployEnv {',
  '  Prod = "prod",',
  '  Stage = "stage",',
  '}',
  'namespace Defaults {',
  '  export const timeoutMs = 5000;',
  '}',
  'class ServiceContext {',
  '  constructor(private readonly cfg: string, public readonly env: DeployEnv) {}',
  '}',
];

describe('[GT-F.145 Wave B] ts-strip-sourcemap across 4 core AST security analyzers', () => {
  it('ast-cookie-security CONTROL PAIR: parses TS enum+namespace+param-props with exact original lines; clean TS stays quiet', () => {
    const badLines = [
      ...TS_PRELUDE,
      'export function mountAuth(app: any, res: any, session: any, tok: string): void {',
      '  const ctx = new ServiceContext("auth", DeployEnv.Prod);',
      '  app.use(session({ secret: "changeme", name: ctx.env }));',
      '  res.cookie("sid", tok, {',
      '    httpOnly: false,',
      '    secure: false,',
      '  });',
      '}',
    ];
    const sessionLine = badLines.findIndex((l) => l.includes('session({')) + 1;
    const httpOnlyLine = badLines.findIndex((l) => l.includes('httpOnly: false')) + 1;
    const secureLine = badLines.findIndex((l) => l.includes('secure: false')) + 1;

    const bad = analyzeJsCookieSecurity(badLines.join('\n'), 'src/auth.ts');
    assert.equal(bad.ok, true);
    assert.deepEqual(
      bad.findings.map((f) => [f.id, f.line]).sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])),
      [
        ['js-weak-secret', sessionLine],
        ['js-httponly-false', httpOnlyLine],
        ['js-secure-false', secureLine],
      ],
    );
    assert.deepEqual(bad.sessionAbsentLines, [sessionLine]);

    const safeLines = [
      ...TS_PRELUDE,
      'export function mountAuth(app: any, res: any, session: any, tok: string): void {',
      '  const ctx = new ServiceContext("auth", DeployEnv.Prod);',
      '  app.use(session({ secret: process.env.SESSION_SECRET, cookie: { secure: true, httpOnly: true }, name: ctx.env }));',
      '  res.cookie("sid", tok, { httpOnly: true, secure: true, sameSite: "lax" });',
      '}',
    ];
    const safe = analyzeJsCookieSecurity(safeLines.join('\n'), 'src/auth-safe.ts');
    assert.equal(safe.ok, true);
    assert.deepEqual(safe.findings, []);
    assert.deepEqual(safe.sessionAbsentLines, []);
  });

  it('ast-crypto-keys CONTROL PAIR: parses TS enum+namespace+param-props with exact original line; clean TS stays quiet', () => {
    const badLines = [
      ...TS_PRELUDE,
      'import crypto from "node:crypto";',
      'export function seal(iv: Buffer): any {',
      '  const ctx = new ServiceContext("enc", DeployEnv.Prod);',
      '  const staticKey = "0123456789abcdef0123456789abcdef";',
      '  if (!ctx.env) return null;',
      '  return crypto.createCipheriv("aes-256-cbc", staticKey, iv);',
      '}',
    ];
    const sinkLine = badLines.findIndex((l) => l.includes('crypto.createCipheriv(')) + 1;

    const bad = analyzeJsCryptoKeys(badLines.join('\n'), 'src/crypto.ts');
    assert.equal(bad.ok, true);
    assert.equal(bad.findings.length, 1);
    assert.equal(bad.findings[0].sink, 'createCipheriv');
    assert.equal(bad.findings[0].line, sinkLine);

    const safeLines = [
      ...TS_PRELUDE,
      'import crypto from "node:crypto";',
      'export function seal(iv: Buffer): any {',
      '  const ctx = new ServiceContext("enc", DeployEnv.Prod);',
      '  const envKey = Buffer.from(process.env.ENC_KEY || "", "hex");',
      '  return ctx.env ? crypto.createCipheriv("aes-256-gcm", envKey, iv) : null;',
      '}',
    ];
    const safe = analyzeJsCryptoKeys(safeLines.join('\n'), 'src/crypto-safe.ts');
    assert.equal(safe.ok, true);
    assert.deepEqual(safe.findings, []);
  });

  it('ast-secret-literals CONTROL PAIR: folds split secret at exact original TS line AND remaps regexSpans accurately', async () => {
    const tail = 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789';
    const badLines = [
      ...TS_PRELUDE,
      'export function loadCred(): string {',
      '  const ctx = new ServiceContext("sec", DeployEnv.Stage);',
      `  const token = "ghp_" + "${tail}";`,
      '  return `${ctx.env}:${token}`;',
      '}',
    ];
    const concatLine = badLines.findIndex((l) => l.includes('"ghp_" +')) + 1;
    const badSrc = badLines.join('\n');

    const bad = extractAstSecretContext(badSrc, 'src/cred.ts');
    assert.equal(bad.ok, true);
    assert.equal(bad.unparsed, false);
    assert.equal(bad.foldedStrings.length, 1);
    assert.equal(bad.foldedStrings[0].value, `ghp_${tail}`);
    assert.equal(bad.foldedStrings[0].line, concatLine);

    const safeLines = [
      ...TS_PRELUDE,
      'export class Detector {',
      '  constructor(private readonly tag: string) {}',
      '  readonly pemRe = /-----BEGIN PRIVATE KEY-----/g;',
      '  match(input: string): boolean { return this.pemRe.test(`${this.tag}:${input}`); }',
      '}',
    ];
    const safeSrc = safeLines.join('\n');
    const safe = extractAstSecretContext(safeSrc, 'src/detector.ts');
    assert.equal(safe.ok, true);
    assert.equal(safe.unparsed, false);
    assert.deepEqual(safe.foldedStrings, []);
    assert.equal(safe.regexSpans.length, 1);
    const [spanStart, spanEnd] = safe.regexSpans[0];
    assert.equal(safeSrc.slice(spanStart, spanEnd), '/-----BEGIN PRIVATE KEY-----/g');

    // End-to-end SecretRotationModule check: regex detector stays quiet, folded secret reports exact TS line
    const root = makeTempDir('gt-f145-secrot-');
    const past = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    for (const [rel, body] of [['src/cred.ts', badSrc], ['src/detector.ts', safeSrc]]) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
      fs.utimesSync(full, past, past);
    }
    const checks = [];
    await new SecretRotationModule().run(
      { addCheck: (name, passed, meta = {}) => checks.push({ name, passed, ...meta }) },
      { projectRoot: root },
    );
    const fails = checks.filter((c) => c.passed === false && c.name.startsWith('secret-rotation:'));
    assert.equal(fails.length, 1);
    assert.equal(fails[0].file, 'src/cred.ts');
    assert.equal(fails[0].kind, 'github-pat');
    assert.equal(fails[0].line, concatLine);
  });

  it('ast-tls-parse + ast-tls-bypass CONTROL PAIR: parses TS enum+namespace+param-props with exact original line; safe TS stays quiet', () => {
    const badLines = [
      ...TS_PRELUDE,
      'import https from "node:https";',
      'export function makeAgent(): any {',
      '  const ctx = new ServiceContext("tls", DeployEnv.Prod);',
      '  return new https.Agent({',
      '    servername: ctx.env,',
      '    rejectUnauthorized: false,',
      '  });',
      '}',
    ];
    const rejectLine = badLines.findIndex((l) => l.includes('rejectUnauthorized: false')) + 1;
    const badSrc = badLines.join('\n');

    const parsed = parseTlsProgram(badSrc, 'src/tls.ts', { ts: null });
    assert.equal(parsed.ok, true);
    assert.ok(parsed.sourceMap && typeof parsed.sourceMap.findEntry === 'function');

    const bad = analyzeJsTlsBypasses(badSrc, 'src/tls.ts', { ts: null });
    assert.equal(bad.ok, true);
    assert.equal(bad.findings.length, 1);
    assert.equal(bad.findings[0].id, 'js-reject-unauthorized');
    assert.equal(bad.findings[0].line, rejectLine);

    const safeLines = [
      ...TS_PRELUDE,
      'import https from "node:https";',
      'export function makeAgent(): any {',
      '  const ctx = new ServiceContext("tls", DeployEnv.Prod);',
      '  return new https.Agent({ servername: ctx.env, rejectUnauthorized: true });',
      '}',
    ];
    const safe = analyzeJsTlsBypasses(safeLines.join('\n'), 'src/tls-safe.ts', { ts: null });
    assert.equal(safe.ok, true);
    assert.deepEqual(safe.findings, []);
  });

  it('ast-tls-parse SHARED NODE/LOC REGRESSION: shorthand, destructuring, import/export never double-remap loc', () => {
    const lines = [
      ...TS_PRELUDE,
      'import { foo } from "./bar";',
      'const { env } = process;',
      'const rejectUnauthorized = false;',
      'const agent = new https.Agent({ rejectUnauthorized });',
      'env.NODE_TLS_REJECT_UNAUTHORIZED = "0";',
      'export { foo };',
    ];
    const lineOf = (needle) => lines.findIndex((l) => l.includes(needle)) + 1;
    const src = lines.join('\n');
    const parsed = parseTlsProgram(src, 'src/shared-locs.ts', { ts: null });
    assert.equal(parsed.ok, true);

    const impSpec = parsed.program.body.find((s) => s.type === 'ImportDeclaration').specifiers[0];
    assert.equal(impSpec.imported.loc.start.line, lineOf('import { foo }'));
    assert.equal(impSpec.local.loc.start.line, lineOf('import { foo }'));

    const envDecl = parsed.program.body.find((s) => s.type === 'VariableDeclaration' && s.declarations[0].id.type === 'ObjectPattern');
    const envProp = envDecl.declarations[0].id.properties[0];
    assert.equal(envProp.key.loc.start.line, lineOf('const { env }'));
    assert.equal(envProp.value.loc.start.line, lineOf('const { env }'));

    const agentDecl = parsed.program.body.find((s) => s.type === 'VariableDeclaration' && s.declarations[0].id.name === 'agent');
    const shorthandProp = agentDecl.declarations[0].init.arguments[0].properties[0];
    assert.equal(shorthandProp.key.loc.start.line, lineOf('{ rejectUnauthorized }'));
    assert.equal(shorthandProp.value.loc.start.line, lineOf('{ rejectUnauthorized }'));

    const expSpec = parsed.program.body.find((s) => s.type === 'ExportNamedDeclaration').specifiers[0];
    assert.equal(expSpec.local.loc.start.line, lineOf('export { foo }'));
    assert.equal(expSpec.exported.loc.start.line, lineOf('export { foo }'));

    const tlsRes = analyzeJsTlsBypasses(src, 'src/shared-locs.ts', { ts: null });
    assert.equal(tlsRes.ok, true);
    assert.deepEqual(
      tlsRes.findings.map((f) => [f.id, f.line]),
      [['js-reject-unauthorized', lineOf('{ rejectUnauthorized }')], ['js-env-bypass', lineOf('NODE_TLS_REJECT_UNAUTHORIZED')]],
    );
  });

  it('ast-secret-literals BOM + DUPLICATE/STRING REGRESSION: UTF-8 BOM handles duplicate regexes and never masks string literals', async () => {
    const dupSrc = '\uFEFFconst r1: RegExp = /-----BEGIN PRIVATE KEY-----/g; const r2: RegExp = /-----BEGIN PRIVATE KEY-----/g;\nenum E { A = 1 }\n';
    const dupCtx = extractAstSecretContext(dupSrc, 'src/dup.ts');
    assert.equal(dupCtx.ok, true);
    assert.equal(dupCtx.regexSpans.length, 2);
    assert.notEqual(dupCtx.regexSpans[0][0], dupCtx.regexSpans[1][0]);
    for (const [s, e] of dupCtx.regexSpans) assert.equal(dupSrc.slice(s, e), '/-----BEGIN PRIVATE KEY-----/g');

    const mixedSrc = '\uFEFFconst leaked = "/-----BEGIN PRIVATE KEY-----/g"; const r1: RegExp = /-----BEGIN PRIVATE KEY-----/g;\nenum E { A = 1 }\n';
    const mixedCtx = extractAstSecretContext(mixedSrc, 'src/mixed.ts');
    assert.equal(mixedCtx.ok, true);
    assert.equal(mixedCtx.regexSpans.length, 1);
    const regexPos = mixedSrc.lastIndexOf('/-----BEGIN PRIVATE KEY-----/g');
    assert.deepEqual(mixedCtx.regexSpans[0], [regexPos, regexPos + '/-----BEGIN PRIVATE KEY-----/g'.length]);

    const root = makeTempDir('gt-f145-bom-');
    const past = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000);
    for (const [rel, body] of [['src/dup.ts', dupSrc], ['src/mixed.ts', mixedSrc]]) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
      fs.utimesSync(full, past, past);
    }
    const checks = [];
    await new SecretRotationModule().run(
      { addCheck: (name, passed, meta = {}) => checks.push({ name, passed, ...meta }) },
      { projectRoot: root },
    );
    const fails = checks.filter((c) => c.passed === false && c.name.startsWith('secret-rotation:'));
    assert.equal(fails.length, 1);
    assert.equal(fails[0].file, 'src/mixed.ts');
    assert.equal(fails[0].kind, 'private-key');
    assert.equal(fails[0].line, 1);
  });

  it('PURE JS FAST PATH: parses .js files directly without TS transform overhead and preserves exact lines', () => {
    const tlsParsed = parseTlsProgram('const a = { rejectUnauthorized: false };\n', 'src/client.js');
    assert.equal(tlsParsed.ok, true);
    assert.equal(tlsParsed.sourceMap, null);

    const cookie = analyzeJsCookieSecurity('res.cookie("sid", tok, { httpOnly: false });\n', 'src/c.js');
    assert.equal(cookie.ok, true);
    assert.deepEqual(cookie.findings.map((f) => [f.id, f.line]), [['js-httponly-false', 1]]);

    const cryptoRes = analyzeJsCryptoKeys('crypto.createHmac("sha256", "hardcoded-key");\n', 'src/k.js');
    assert.equal(cryptoRes.ok, true);
    assert.deepEqual(cryptoRes.findings.map((f) => [f.sink, f.line]), [['createHmac', 1]]);

    const secret = extractAstSecretContext('const k = "ghp_" + "aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789";\n', 'src/s.js');
    assert.equal(secret.ok, true);
    assert.equal(secret.unparsed, false);
    assert.equal(secret.foldedStrings[0].line, 1);
  });

  it('FAIL-CLOSED HONESTY CONTROL: genuinely broken JS/TS syntax fails closed as unparsed / not-checked on all 4 analyzers', () => {
    const brokenCases = [
      ['src/broken.ts', 'enum Broken { A = 1\nfunction ( { httpOnly: false; createHmac("sha256", "k"); rejectUnauthorized: false; "ghp_" + "x"'],
      ['src/broken.js', 'function ( { httpOnly: false; createHmac("sha256", "k"); rejectUnauthorized: false; "ghp_" + "x"'],
    ];
    for (const [filePath, src] of brokenCases) {
      const cookie = analyzeJsCookieSecurity(src, filePath);
      assert.equal(cookie.ok, false, `cookie should fail closed on ${filePath}`);
      assert.equal(cookie.reason, 'parse_error');
      assert.deepEqual(cookie.findings, []);

      const cryptoRes = analyzeJsCryptoKeys(src, filePath);
      assert.equal(cryptoRes.ok, false, `crypto should fail closed on ${filePath}`);
      assert.equal(cryptoRes.reason, 'parse_error');
      assert.deepEqual(cryptoRes.findings, []);

      const secret = extractAstSecretContext(src, filePath);
      assert.equal(secret.ok, false, `secret-literals should fail closed on ${filePath}`);
      assert.equal(secret.unparsed, true);
      assert.equal(secret.reason, 'parse_error');
      assert.deepEqual(secret.foldedStrings, []);
      assert.deepEqual(secret.regexSpans, []);

      const tlsParsed = parseTlsProgram(src, filePath, { ts: null });
      assert.equal(tlsParsed.ok, false, `tls-parse should fail closed on ${filePath}`);
      assert.equal(tlsParsed.reason, 'parse_error');

      const tlsBypass = analyzeJsTlsBypasses(src, filePath, { ts: null });
      assert.equal(tlsBypass.ok, false, `tls-bypass should fail closed on ${filePath}`);
      assert.equal(tlsBypass.reason, 'parse_error');
      assert.deepEqual(tlsBypass.findings, []);
    }
  });
});
