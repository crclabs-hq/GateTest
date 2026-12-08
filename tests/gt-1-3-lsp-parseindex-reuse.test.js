'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { loadAcorn, resetParserLoaderCache } = require('../src/core/js-parser-loader');
const { ParseIndex } = require('../src/core/parse-index');
const { analyzeDocument, GateTestLspSession } = require('../src/core/lsp-server');
const { analyzeJsTlsBypasses } = require('../src/core/ast-tls-bypass');
const { parseProgram: parseTlsProgram } = require('../src/core/ast-tls-parse');
const { analyzeJsTaint } = require('../src/core/cfg-taint');
const { analyzeSsrfAst } = require('../src/core/ast-ssrf');
const { findAstReconstructedSecrets } = require('../src/core/ast-secrets');
const { analyzeJsCookieSecurity } = require('../src/core/ast-cookie-security');
const TlsSecurityModule = require('../src/modules/tls-security');

const ROOT = path.resolve(__dirname, '..');

const ALL_FIVE_PROVERS_JS = [
  'const PFX = "AKIA";',
  'const accessKey = PFX + "IOSFODNN7EXAMPLE";',
  'const verifyCert = false;',
  'const tlsOpts = { rejectUnauthorized: verifyCert };',
  'function handleOrder(req, res, db) {',
  '  const id = req.query.id;',
  '  db.query("SELECT * FROM orders WHERE id = " + id);',
  '  const hook = req.query.hook;',
  '  fetch(hook);',
  '  res.cookie("sid", "tok", { httpOnly: false, secure: false });',
  '}',
  'module.exports = { accessKey, tlsOpts, handleOrder };',
].join('\n');

const CLEAN_CONTROL_JS = [
  'const https = require("https");',
  'const verifyCert = true;',
  'const agent = new https.Agent({ rejectUnauthorized: verifyCert });',
  'function handleSafe(req, res, db) {',
  '  const id = Number(req.query.id);',
  '  db.query("SELECT * FROM orders WHERE id = $1", [id]);',
  '  res.cookie("sid", "tok", { httpOnly: true, secure: true, sameSite: "strict" });',
  '}',
  'module.exports = { agent, handleSafe };',
].join('\n');

describe('[GT-1.3] LSP ParseIndex reuse & initialize parser pre-warming', () => {
  it('parses a multi-prover JS file with Acorn at most ONCE across all 5 LSP provers and preserves exact diagnostic parity', () => {
    const acorn = loadAcorn();
    assert.ok(acorn && typeof acorn.parse === 'function', 'acorn parser must be available');

    const origParse = acorn.parse;
    let parseCalls = 0;
    acorn.parse = function countedParse(...args) {
      parseCalls += 1;
      return origParse.apply(this, args);
    };

    try {
      const parseIndex = new ParseIndex();
      const diags = analyzeDocument('file:///workspace/bench.js', ALL_FIVE_PROVERS_JS, 'javascript', parseIndex);

      assert.strictEqual(parseCalls, 1, `expected exactly 1 acorn.parse call across all 5 provers, got ${parseCalls}`);
      assert.strictEqual(parseIndex.stats().misses, 1);
      assert.strictEqual(parseIndex.stats().hits, 4);

      const codes = diags.map((d) => String(d.code));
      assert.ok(codes.some((c) => c.startsWith('cfg-taint:')), `missing cfg-taint diagnostic: ${JSON.stringify(codes)}`);
      assert.ok(codes.some((c) => c.startsWith('ssrf:')), `missing ssrf diagnostic: ${JSON.stringify(codes)}`);
      assert.ok(codes.some((c) => c.startsWith('tls-security:')), `missing tls-security diagnostic: ${JSON.stringify(codes)}`);
      assert.ok(codes.some((c) => c.startsWith('secrets:')), `missing secrets diagnostic: ${JSON.stringify(codes)}`);
      assert.ok(codes.some((c) => c.startsWith('cookie-security:')), `missing cookie-security diagnostic: ${JSON.stringify(codes)}`);

      // Parity check against direct prover invocations without ParseIndex
      const directTaint = analyzeJsTaint(ALL_FIVE_PROVERS_JS, '/workspace/bench.js');
      const directSsrf = analyzeSsrfAst(ALL_FIVE_PROVERS_JS, '/workspace/bench.js');
      const directTls = analyzeJsTlsBypasses(ALL_FIVE_PROVERS_JS, '/workspace/bench.js');
      const directSecrets = findAstReconstructedSecrets('/workspace/bench.js', ALL_FIVE_PROVERS_JS, {
        vendorPatterns: [{ type: 'Cloud Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ }],
      });
      const directCookie = analyzeJsCookieSecurity(ALL_FIVE_PROVERS_JS, '/workspace/bench.js');

      const expectedLines = {
        taint: directTaint.findings.map((f) => f.line).sort((a, b) => a - b),
        ssrf: directSsrf.findings.map((f) => f.line).sort((a, b) => a - b),
        tls: directTls.findings.map((f) => f.line).sort((a, b) => a - b),
        secrets: directSecrets.map((f) => f.line).sort((a, b) => a - b),
        cookie: directCookie.findings.map((f) => f.line).sort((a, b) => a - b),
      };
      const linesByPrefix = (prefix) => diags
        .filter((d) => String(d.code).startsWith(prefix))
        .map((d) => d.range.start.line + 1)
        .sort((a, b) => a - b);

      assert.deepStrictEqual(linesByPrefix('cfg-taint:'), expectedLines.taint);
      assert.deepStrictEqual(linesByPrefix('ssrf:'), expectedLines.ssrf);
      assert.deepStrictEqual(linesByPrefix('tls-security:'), expectedLines.tls);
      assert.deepStrictEqual(linesByPrefix('secrets:'), expectedLines.secrets);
      assert.deepStrictEqual(linesByPrefix('cookie-security:'), expectedLines.cookie);
    } finally {
      acorn.parse = origParse;
    }
  });

  it('negative control: clean JS file produces 0 diagnostics and parses at most once', () => {
    const acorn = loadAcorn();
    const origParse = acorn.parse;
    let parseCalls = 0;
    acorn.parse = function countedParse(...args) {
      parseCalls += 1;
      return origParse.apply(this, args);
    };

    try {
      const parseIndex = new ParseIndex();
      const diags = analyzeDocument('file:///workspace/clean.js', CLEAN_CONTROL_JS, 'javascript', parseIndex);
      assert.deepStrictEqual(diags, []);
      assert.ok(parseCalls <= 1, `expected at most 1 acorn.parse call on clean JS, got ${parseCalls}`);
    } finally {
      acorn.parse = origParse;
    }
  });

  it('preserves options.ts === null fallback path in ast-tls-parse / ast-tls-bypass even when parseIndex is provided', () => {
    const tsSource = [
      'export interface TlsSpec { rejectUnauthorized: false; }',
      'enum Mode { Strict = 1, Loose = 2 }',
      'const verify = false;',
      'export const opts = { rejectUnauthorized: verify };',
    ].join('\n');

    let indexCalled = false;
    const fakeIndex = {
      parse() {
        indexCalled = true;
        return { ok: true, dialect: 'typescript', ast: { unexpected: true } };
      },
    };

    const parsed = parseTlsProgram(tsSource, 'src/client.ts', { ts: null, parseIndex: fakeIndex });
    assert.strictEqual(indexCalled, false, 'options.ts === null must not short-circuit through ParseIndex on .ts files');
    assert.strictEqual(parsed.ok, true);
    assert.ok(parsed.program && parsed.program.type === 'Program');

    const withNullTs = analyzeJsTlsBypasses(tsSource, 'src/client.ts', { ts: null, parseIndex: fakeIndex });
    const withRealIndexNullTs = analyzeJsTlsBypasses(tsSource, 'src/client.ts', { ts: null, parseIndex: new ParseIndex() });
    const standalone = analyzeJsTlsBypasses(tsSource, 'src/client.ts', { ts: null });
    assert.strictEqual(withNullTs.ok, true);
    assert.deepStrictEqual(withNullTs.findings, standalone.findings);
    assert.deepStrictEqual(withRealIndexNullTs.findings, standalone.findings);
    assert.strictEqual(withNullTs.findings.length, 1);
    assert.strictEqual(withNullTs.findings[0].id, 'js-reject-unauthorized');
    assert.strictEqual(withNullTs.findings[0].line, 4);
  });

  it('bypasses parseIndex when a distinct custom options.ts compiler is passed and accepts explicit options = null', () => {
    const tsSource = 'export const opts = { rejectUnauthorized: false };\n';
    let indexParseCalled = false;
    const fakeIndex = {
      _ts: null,
      parse() {
        indexParseCalled = true;
        return { ok: true, dialect: 'typescript', ast: { foreign: true } };
      },
    };

    let customCreateCalled = false;
    const customMockTs = {
      ScriptKind: { TS: 3, TSX: 4, JSX: 2 },
      ScriptTarget: { Latest: 99 },
      SyntaxKind: { TrueKeyword: 1, FalseKeyword: 2, ExclamationToken: 3, PlusToken: 4, MinusToken: 5 },
      createSourceFile(filePath) {
        customCreateCalled = true;
        return {
          _kind: 'SourceFile',
          filePath,
          pos: 0,
          statements: [],
          parseDiagnostics: [],
          getLineAndCharacterOfPosition: () => ({ line: 0, character: 0 }),
        };
      },
      isInterfaceDeclaration: () => false,
      isTypeAliasDeclaration: () => false,
      isTypeLiteralNode: () => false,
      isSourceFile: (n) => Boolean(n && n._kind === 'SourceFile'),
    };

    const customRes = parseTlsProgram(tsSource, 'src/custom.ts', { ts: customMockTs, parseIndex: fakeIndex });
    assert.strictEqual(indexParseCalled, false, 'custom options.ts distinct from parseIndex._ts must bypass parseIndex');
    assert.strictEqual(customCreateCalled, true, 'custom options.ts.createSourceFile must be invoked');
    assert.strictEqual(customRes.ok, true);
    assert.deepStrictEqual(customRes.program.body, []);

    const nullOptsRes = parseTlsProgram('const x = 1;\n', 'a.js', null);
    assert.strictEqual(nullOptsRes.ok, true);
    assert.strictEqual(nullOptsRes.program.type, 'Program');
  });

  it('TlsSecurityModule forwards shared config.parseIndex to avoid redundant Acorn parses during CLI scans', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tls-idx-'));
    const acorn = loadAcorn();
    const origParse = acorn.parse;
    let parseCalls = 0;
    acorn.parse = function countedParse(...args) {
      parseCalls += 1;
      return origParse.apply(this, args);
    };

    try {
      const code = 'const bad = false;\nconst cfg = { rejectUnauthorized: bad };\nmodule.exports = cfg;\n';
      const rel = 'src/client.js';
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, code, 'utf8');

      const parseIndex = new ParseIndex(tmp);
      parseIndex.parse(rel, code);
      assert.strictEqual(parseCalls, 1);

      const mod = new TlsSecurityModule();
      const checks = [];
      await mod.run(
        { addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) },
        { projectRoot: tmp, parseIndex },
      );

      assert.strictEqual(parseCalls, 1, `TlsSecurityModule should reuse cached AST from parseIndex (got ${parseCalls} parses)`);
      assert.ok(checks.some((c) => c.passed === false && c.name === 'tls-security:js-reject-unauthorized:src/client.js:2'));
    } finally {
      acorn.parse = origParse;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('GateTestLspSession initialize pre-warms acorn safely and does not throw when acorn is unavailable', () => {
    const origLoad = Module._load;
    let acornLoadAttempts = 0;
    Module._load = function interceptedLoad(request, parent, isMain) {
      if (request === 'acorn') {
        acornLoadAttempts += 1;
        const err = new Error('Simulated missing acorn');
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return origLoad.call(this, request, parent, isMain);
    };
    resetParserLoaderCache();

    try {
      const outbound = [];
      const session = new GateTestLspSession((msg) => outbound.push(msg));
      session.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.strictEqual(acornLoadAttempts, 1, 'initialize must pre-warm loadAcorn()');
      assert.strictEqual(outbound.length, 1);
      assert.strictEqual(outbound[0].result.serverInfo.name, 'gatetest-lsp');
    } finally {
      Module._load = origLoad;
      resetParserLoaderCache();
    }
  });

  it('analyzeJsTaint does not load the TypeScript compiler when analyzing plain .js files', () => {
    const origLoad = Module._load;
    let tsLoadAttempts = 0;
    Module._load = function interceptedLoad(request, parent, isMain) {
      if (request === 'typescript') {
        tsLoadAttempts += 1;
      }
      return origLoad.call(this, request, parent, isMain);
    };
    resetParserLoaderCache();

    try {
      const parseIndex = new ParseIndex();
      const res = analyzeJsTaint(ALL_FIVE_PROVERS_JS, '/workspace/plain.js', { parseIndex });
      assert.strictEqual(res.status, 'analyzed');
      assert.ok(res.findings.length >= 1);
      assert.strictEqual(tsLoadAttempts, 0, 'plain .js analysis must not eagerly load typescript');
    } finally {
      Module._load = origLoad;
      resetParserLoaderCache();
    }
  });

  it('runLspSurfaceCheck passes well under the 2000ms latency budget', async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'verify-m3-surfaces.mjs')).href);
    const res = await mod.runLspSurfaceCheck();
    assert.strictEqual(res.passed, true);
    assert.ok(res.js10kOpenMs > 0 && res.js10kOpenMs < 2000, `js10kOpenMs=${res.js10kOpenMs}ms`);
    assert.ok(res.js10kIncrementalMs > 0 && res.js10kIncrementalMs < 2000, `js10kIncrementalMs=${res.js10kIncrementalMs}ms`);
    assert.strictEqual(res.jsIncrementalDeltaVerified, true);
  });
});
