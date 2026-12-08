'use strict';

/**
 * Control-pair regression tests for GT-F.145 / GT-F.146 / GT-F.148 shared
 * TypeScript transform + SourceMap remapping (`src/core/ts-strip-sourcemap.js`).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { stripTypeScriptWithSourceMap, resolveOriginalLocation, remapAstLocations } = require('../src/core/ts-strip-sourcemap');
const { parseEstreeWithRanges } = require('../src/core/ast-auth-exports');
const { analyzePlaywrightRouteContainment } = require('../src/core/playwright-route-containment');
const { analyzeUntrustedPageTimeouts } = require('../src/core/untrusted-page-timeout');
const { BOUNDED_HELPERS, analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');
const SecurityModule = require('../src/modules/security');

const TS_PRELUDE = [
  'enum ContainmentMode { Strict = "strict", Relaxed = "relaxed" }',
  'namespace RuntimeConfig { export const maxMs = 5000; }',
  'class WorkerBox {',
  '  constructor(public readonly mode: ContainmentMode, private label: string) {}',
  '}',
];

async function scanWithSecurityModule(files) {
  const root = makeTempDir('gt-ts-sm-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  const checks = [];
  const result = {
    checks,
    addCheck(name, passed, meta = {}) {
      checks.push({ name, passed, severity: meta.severity || (passed ? 'info' : 'error'), ...meta });
    },
  };
  await new SecurityModule().run(result, { projectRoot: root, getModuleConfig: () => ({}) });
  return checks;
}

describe('[GT-F.145/146/148] ts-strip-sourcemap helper and 3-analyzer control pairs', () => {
  it('HELPER: uses strip mode when sufficient, transform+SourceMap for enum/namespace/param-props, and handles null/malformed maps', () => {
    const plain = stripTypeScriptWithSourceMap('export const add = (a: number, b: number): number => a + b;');
    assert.deepEqual([plain.ok, plain.sourceMap], [true, null]);
    assert.deepEqual(resolveOriginalLocation(null, { line: 7, column: 4 }), { line: 7, column: 4 });
    assert.deepEqual(resolveOriginalLocation({ findEntry: () => ({}) }, { line: 9, column: 2 }), { line: 9, column: 2 });
    assert.deepEqual(stripTypeScriptWithSourceMap(null), { ok: false, reason: 'invalid_source' });

    const src = [
      '//# sourceMappingURL=data:application/json;base64,NOT_JSON',
      ...TS_PRELUDE,
      'export const result = new WorkerBox(ContainmentMode.Strict, String(RuntimeConfig.maxMs));',
      '//# sourceMappingURL=data:application/json;base64,ALSO_NOT_JSON',
    ].join('\n');
    const transformed = stripTypeScriptWithSourceMap(src);
    assert.equal(transformed.ok, true);
    assert.ok(transformed.sourceMap && typeof transformed.sourceMap.findEntry === 'function');
    assert.ok(!transformed.code.includes('eyJ2ZXJzaW9u'));
  });

  it('GT-F.145 CONTROL PAIR: parses TS enum/namespace/param-props and reports exact delta=0 original line; safe pair stays quiet', () => {
    const badLines = [
      ...TS_PRELUDE,
      'export async function render(page: any, url: string): Promise<void> {',
      '  const box = new WorkerBox(ContainmentMode.Strict, url);',
      '  await page.route("**/*", (r: any) => r.abort());',
      '  await page.goto(url, { timeout: RuntimeConfig.maxMs + Number(Boolean(box)) });',
      '}',
    ];
    const expectedLine = badLines.findIndex((l) => l.includes('page.route(')) + 1;
    const expectedCol = badLines[expectedLine - 1].indexOf('page.route(');
    const bad = analyzePlaywrightRouteContainment(badLines.join('\n'), { filePath: 'render.ts' });
    assert.equal(bad.unparsed, false);
    assert.equal(bad.checked, true);
    assert.equal(bad.findings.length, 1);
    assert.equal(bad.findings[0].line, expectedLine);
    assert.equal(bad.findings[0].column, expectedCol);

    const safeLines = [
      ...TS_PRELUDE,
      'export async function render(browser: any, url: string): Promise<void> {',
      '  const ctx = await browser.newContext({ offline: true });',
      '  await ctx.route("**/*", (r: any) => r.abort());',
      '  await (await ctx.newPage()).goto(url);',
      '}',
    ];
    const safe = analyzePlaywrightRouteContainment(safeLines.join('\n'), { filePath: 'render.ts' });
    assert.equal(safe.unparsed, false);
    assert.equal(safe.status, 'passed');
    assert.equal(safe.findings.length, 0);
  });

  it('GT-F.146 CONTROL PAIR: parses TS enum/namespace/param-props and reports exact delta=0 original lines; bounded pair stays quiet', () => {
    const badLines = [
      ...TS_PRELUDE,
      'export async function scrape(page: any, url: string): Promise<string> {',
      '  const box = new WorkerBox(ContainmentMode.Relaxed, url);',
      '  await page.goto(url);',
      '  const title = await page.evaluate(() => document.title);',
      '  return `${box.mode}:${title}`;',
      '}',
    ];
    const gotoLine = badLines.findIndex((l) => l.includes('page.goto(')) + 1;
    const evalLine = badLines.findIndex((l) => l.includes('page.evaluate(')) + 1;
    const bad = analyzeUntrustedPageTimeouts(badLines.join('\n'), { filePath: 'scrape.ts' });
    assert.equal(bad.unparsed, false);
    assert.equal(bad.checked, true);
    assert.equal(bad.findings.length, 2);
    assert.deepEqual(bad.findings.map((f) => [f.method, f.line]), [['goto', gotoLine], ['evaluate', evalLine]]);

    const safeLines = [
      ...TS_PRELUDE,
      'export async function scrape(page: any, url: string): Promise<string> {',
      '  const deadline = AbortSignal.timeout(RuntimeConfig.maxMs);',
      '  await page.goto(url, { timeout: RuntimeConfig.maxMs });',
      '  const title = await Promise.race([page.evaluate(() => document.title), deadline]);',
      '  return String(title);',
      '}',
    ];
    const safe = analyzeUntrustedPageTimeouts(safeLines.join('\n'), { filePath: 'scrape.ts' });
    assert.equal(safe.unparsed, false);
    assert.equal(safe.status, 'passed');
    assert.equal(safe.findings.length, 0);
  });

  it('GT-F.148 CONTROL PAIR: parses TS enum/namespace/param-props at exact delta=0 line, includes readJsonBody/readJsonObject', () => {
    assert.equal(BOUNDED_HELPERS.has('readJsonBody'), true);
    assert.equal(BOUNDED_HELPERS.has('readJsonObject'), true);

    const badLines = [
      ...TS_PRELUDE,
      'export async function POST(req: Request): Promise<Response> {',
      '  const box = new WorkerBox(ContainmentMode.Strict, String(RuntimeConfig.maxMs));',
      '  const payload = await req.json();',
      '  return Response.json({ mode: box.mode, payload });',
      '}',
    ];
    const expectedLine = badLines.findIndex((l) => l.includes('req.json()')) + 1;
    const expectedCol = badLines[expectedLine - 1].indexOf('req.json()');
    const bad = analyzeUnboundedRequestBody(badLines.join('\n'), { filePath: 'app/api/items/route.ts' });
    assert.equal(bad.unparsed, false);
    assert.equal(bad.checked, true);
    assert.equal(bad.findings.length, 1);
    assert.equal(bad.findings[0].line, expectedLine);
    assert.equal(bad.findings[0].column, expectedCol);

    const safeLines = [
      ...TS_PRELUDE,
      'export async function POST(req: Request): Promise<Response> {',
      '  const parsed = await readJsonBody(req);',
      '  return Response.json({ parsed });',
      '}',
    ];
    const safe = analyzeUnboundedRequestBody(safeLines.join('\n'), { filePath: 'app/api/items/route.ts' });
    assert.equal(safe.unparsed, false);
    assert.equal(safe.status, 'clean');
    assert.equal(safe.findings.length, 0);
  });

  it('MALFORMED PRE-EXISTING SOURCE MAP COMMENT: does not break SourceMap extraction or delta=0 remapping on all 3 analyzers', () => {
    const poison = '//# sourceMappingURL=data:application/json;base64,NOT_JSON';
    const src145 = [poison, ...TS_PRELUDE, 'export async function f(page: any) {', '  await page.route("**/*", (r: any) => r.abort());', '}', poison];
    const src146 = [poison, ...TS_PRELUDE, 'export async function f(page: any) {', '  return await page.evaluate(() => document.title);', '}', poison];
    const src148 = [poison, ...TS_PRELUDE, 'export async function POST(req: Request) {', '  return Response.json(await req.json());', '}', poison];

    const r145 = analyzePlaywrightRouteContainment(src145.join('\n'), { filePath: 'a.ts' });
    const r146 = analyzeUntrustedPageTimeouts(src146.join('\n'), { filePath: 'b.ts' });
    const r148 = analyzeUnboundedRequestBody(src148.join('\n'), { filePath: 'c.ts' });
    assert.equal(r145.findings[0].line, src145.findIndex((l) => l.includes('page.route(')) + 1);
    assert.equal(r146.findings[0].line, src146.findIndex((l) => l.includes('page.evaluate(')) + 1);
    assert.equal(r148.findings[0].line, src148.findIndex((l) => l.includes('req.json()')) + 1);
  });

  it('WIRING SUPPRESSION CONTROL PAIR: gatetest-pattern-ok on original line after TS enum suppresses all 3 rules via SecurityModule', async () => {
    const mkRoute = (suppress) => [
      ...TS_PRELUDE,
      'export async function render(page: any, url: string) {',
      ...(suppress ? ['  // gatetest-pattern-ok'] : []),
      '  await page.route("**/*", (r: any) => r.abort());',
      '  await page.goto(url, { timeout: 5000 });',
      '}',
    ].join('\n');
    const mkTimeout = (suppress) => [
      ...TS_PRELUDE,
      'export async function scrape(page: any) {',
      ...(suppress ? ['  // gatetest-pattern-ok'] : []),
      '  return await page.evaluate(() => document.title);',
      '}',
    ].join('\n');
    const mkBody = (suppress) => [
      ...TS_PRELUDE,
      'export async function POST(req: Request) {',
      ...(suppress ? ['  // gatetest-pattern-ok'] : []),
      '  const body = await req.json();',
      '  return Response.json(body);',
      '}',
    ].join('\n');

    const unsuppressed = await scanWithSecurityModule({
      'src/render.ts': mkRoute(false),
      'src/scrape.ts': mkTimeout(false),
      'src/api/route.ts': mkBody(false),
    });
    const f145 = unsuppressed.filter((c) => !c.passed && c.name.startsWith('security:playwright-route-sole-containment:'));
    const f146 = unsuppressed.filter((c) => !c.passed && c.name.startsWith('security:untrusted-page-eval-no-deadline:'));
    const f148 = unsuppressed.filter((c) => !c.passed && c.name.startsWith('security:unbounded-request-body:'));
    assert.equal(f145.length, 1);
    assert.equal(f146.length, 1);
    assert.equal(f148.length, 1);
    assert.equal(f145[0].line, TS_PRELUDE.length + 2);
    assert.equal(f146[0].line, TS_PRELUDE.length + 2);
    assert.equal(f148[0].line, TS_PRELUDE.length + 2);

    const suppressed = await scanWithSecurityModule({
      'src/render.ts': mkRoute(true),
      'src/scrape.ts': mkTimeout(true),
      'src/api/route.ts': mkBody(true),
    });
    assert.equal(suppressed.filter((c) => !c.passed && c.name.startsWith('security:playwright-route-sole-containment:')).length, 0);
    assert.equal(suppressed.filter((c) => !c.passed && c.name.startsWith('security:untrusted-page-eval-no-deadline:')).length, 0);
    assert.equal(suppressed.filter((c) => !c.passed && c.name.startsWith('security:unbounded-request-body:')).length, 0);
    assert.equal(suppressed.some((c) => c.name === 'security:ast-security-not-checked'), false);
  });

  it('HONESTY CONTROL: malformed TS and JS syntax still fail closed as not_checked / unparsed: true on all 3 analyzers', () => {
    const brokenTs = 'enum Broken { A = 1\nexport async function POST(req: Request { await req.json(); page.route(; page.evaluate(;';
    const brokenJs = 'function broken( { page.route( ; page.evaluate( ; req.json( ;';
    for (const [src, filePath] of [[brokenTs, 'broken.ts'], [brokenJs, 'broken.js']]) {
      for (const res of [
        analyzePlaywrightRouteContainment(src, { filePath }),
        analyzeUntrustedPageTimeouts(src, { filePath }),
        analyzeUnboundedRequestBody(src, { filePath }),
      ]) {
        assert.equal(res.status, 'not_checked');
        assert.equal(res.checked, false);
        assert.equal(res.unparsed, true);
        assert.deepEqual(res.findings, []);
      }
    }
  });

  it('CANONICAL remapAstLocations: micro-hardenings (a) unmapped end-segment, (b) end<start clamp, (c) U+2028/U+2029, 3000-deep AST, and zero duplicate callers', () => {
    // (a) Unmapped end-segment guard: unmapped entry must NOT over-advance column; mapped entry still advances
    const origLine = 'const alpha = "1234567890abcdef";';
    const makeNode = (sCol, eCol) => ({
      type: 'Identifier', start: sCol, end: eCol, range: [sCol, eCol],
      loc: { start: { line: 1, column: sCol }, end: { line: 1, column: eCol } },
    });
    const unmapped = makeNode(6, 11);
    remapAstLocations(unmapped, { findEntry: () => ({ generatedLine: 0, generatedColumn: 0 }) }, origLine, { remapRanges: true });
    assert.deepEqual(unmapped.loc.end, { line: 1, column: 11 });
    assert.deepEqual(unmapped.range, [6, 11]);
    const negUnmapped = makeNode(6, 11);
    remapAstLocations(negUnmapped, { findEntry: () => ({ generatedLine: 0, generatedColumn: 0, originalLine: -1, originalColumn: -1 }) }, origLine, { remapRanges: true });
    assert.deepEqual(negUnmapped.loc.end, { line: 1, column: 11 });
    const mapped = makeNode(6, 11);
    remapAstLocations(mapped, { findEntry: () => ({ generatedLine: 0, generatedColumn: 6, originalLine: 0, originalColumn: 6 }) }, origLine, { remapRanges: true });
    assert.deepEqual(mapped.loc.end, { line: 1, column: 11 });

    // (b) Synthetic inverted end < start clamps loc.end = { ...loc.start } consistently with start/end/range
    const invertedSrc = 'line0();\nconst a = 1;\nconst b = 2;\n';
    const invMap = {
      findEntry: (line) => (line === 0
        ? { generatedLine: 0, generatedColumn: 0, originalLine: 2, originalColumn: 6 }
        : { generatedLine: 1, generatedColumn: 0, originalLine: 0, originalColumn: 2 }),
    };
    const invNode = {
      type: 'ExpressionStatement', start: 0, end: 20, range: [0, 20],
      loc: { start: { line: 1, column: 0 }, end: { line: 2, column: 0 } },
    };
    remapAstLocations(invNode, invMap, invertedSrc, { remapRanges: true });
    assert.deepEqual(invNode.loc.start, { line: 3, column: 6 });
    assert.deepEqual(invNode.loc.end, { line: 3, column: 6 });
    assert.notEqual(invNode.loc.end, invNode.loc.start);
    assert.equal(invNode.start, invNode.end);
    assert.deepEqual(invNode.range, [invNode.start, invNode.start]);
    assert.equal(invertedSrc.slice(invNode.start, invNode.start + 1), 'b');

    // (c) Raw U+2028 / U+2029 inside TS string literals must NOT shift line-start table
    const u2028Lines = [
      'enum Mode { A = 1 }',
      'const sep = "hello\u2028world\u2029tail";',
      'export const target = Mode.A;',
    ];
    const u2028Src = u2028Lines.join('\n');
    const parsedU2028 = parseEstreeWithRanges('src/u2028.ts', u2028Src);
    assert.ok(parsedU2028.ast);
    const expStmt = parsedU2028.ast.body.find((s) => s.type === 'ExportNamedDeclaration');
    assert.ok(expStmt);
    assert.equal(expStmt.loc.start.line, 3);
    assert.equal(u2028Src.slice(expStmt.start, expStmt.end), 'export const target = Mode.A;');

    // Iterative traversal safety on 3,000-deep nested AST with stripped BOM
    let deep = { type: 'Identifier', name: 'x', start: 3000, end: 3001, range: [3000, 3001], loc: { start: { line: 1, column: 3000 }, end: { line: 1, column: 3001 } } };
    const leaf = deep;
    for (let i = 2999; i >= 0; i -= 1) {
      deep = { type: 'UnaryExpression', operator: '!', argument: deep, start: i, end: 3001, range: [i, 3001], loc: { start: { line: 1, column: i }, end: { line: 1, column: 3001 } } };
    }
    remapAstLocations(deep, null, `\uFEFF${'!'.repeat(3000)}x`, { bomStripped: true, remapRanges: true });
    assert.equal(leaf.loc.start.column, 3001);
    assert.deepEqual(leaf.range, [3001, 3002]);

    // Anti-accretion guard: all 8 callers delegate to canonical remapAstLocations with zero local duplicates
    const callers = [
      'ast-tls-parse.js', 'ast-auth-exports.js', 'ast-prompt-parse.js', 'ast-secrets.js',
      'ai-app-ast.js', 'ai-inventory-ast.js', 'npm-import-extractor.js', 'sentry-consent-gate.js',
    ];
    for (const file of callers) {
      const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', file), 'utf8');
      assert.equal(/\bfunction\s+remapAstLocations\b/.test(text), false, `${file} must not declare local remapAstLocations`);
      assert.equal(/\bfunction\s+(?:buildLineTable|remapPos)\b/.test(text), false, `${file} must not declare local buildLineTable/remapPos`);
      assert.equal(/\bremapAstLocations\b/.test(text), true, `${file} must import canonical remapAstLocations`);
    }
  });
});
