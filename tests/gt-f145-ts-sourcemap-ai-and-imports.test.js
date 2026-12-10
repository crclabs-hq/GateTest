'use strict';

/**
 * Control-pair regression tests for [GT-F.145] Post-#11678 Wave F1:
 * wiring `src/core/ts-strip-sourcemap.js` into `ai-inventory-ast.js`,
 * `ai-app-ast.js`, `npm-import-extractor.js`, and `sentry-consent-gate.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const { inventoryAiAssets } = require('../src/core/ai-inventory-ast');
const { parseFileToEstree, collectRouteHandlers, findDbWriteCall } = require('../src/core/ai-app-ast');
const { analyzeAiAppDirectory } = require('../src/core/ai-app-invariants');
const { extractProjectImports } = require('../src/core/npm-import-extractor');
const { auditSentryConfigSource } = require('../src/core/sentry-consent-gate');

const TS_PRELUDE = [
  'enum ExecMode { Strict = "strict", Relaxed = "relaxed" }',
  'namespace RuntimeMeta { export const version = 2; }',
  'class Holder {',
  '  constructor(public readonly x: string, private mode: ExecMode = ExecMode.Strict) {}',
  '}',
];

function lineOf(lines, needle) {
  const idx = lines.findIndex((l) => l.includes(needle));
  assert.ok(idx >= 0, `expected needle in fixture: ${needle}`);
  return idx + 1;
}

function withTempProject(files, fn) {
  const root = makeTempDir('gt-f145-w1-');
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    return fn(root);
  } finally {
    removeTempDir(root);
  }
}

describe('[GT-F.145] Wave F1: SourceMap TS transform across ai-inventory, ai-app, npm-import, sentry-consent', () => {
  it('1. ai-inventory-ast CONTROL PAIR: enum/namespace/param-props exact line, clean control, and fail-closed broken TS', () => {
    const posLines = [
      ...TS_PRELUDE,
      'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";',
      'const mod = require("langchain/chains");',
      'export const holder = new Holder(String(RuntimeMeta.version), ExecMode.Strict);',
      'export { McpServer, mod };',
    ];
    const pos = inventoryAiAssets([{ path: 'src/agent.ts', content: posLines.join('\n') }]);
    assert.deepEqual(pos.notChecked, []);
    assert.equal(pos.sdkImports.length, 2);
    assert.deepEqual(
      pos.sdkImports.map((i) => [i.name, i.line]),
      [
        ['@modelcontextprotocol/sdk', lineOf(posLines, '@modelcontextprotocol/sdk')],
        ['langchain', lineOf(posLines, 'require("langchain/chains")')],
      ],
    );

    const cleanLines = [
      ...TS_PRELUDE,
      'import path from "node:path";',
      'export const label = path.basename(new Holder("clean").x);',
    ];
    const clean = inventoryAiAssets([{ path: 'src/clean.ts', content: cleanLines.join('\n') }]);
    assert.deepEqual(clean.notChecked, []);
    assert.equal(clean.sdkImports.length, 0);
    assert.equal(clean.summary.totalAssets, 0);

    const broken = inventoryAiAssets([{ path: 'src/broken.ts', content: 'enum Broken { A = 1\nimport x from "langchain"; function bad( {' }]);
    assert.equal(broken.sdkImports.length, 0);
    assert.equal(broken.notChecked.length, 1);
    assert.equal(broken.notChecked[0].path, 'src/broken.ts');
  });

  it('2. ai-app-ast & ai-app-invariants CONTROL PAIR: enum/namespace/param-props exact line, clean control, and fail-closed broken TS', () => {
    const badLines = [
      ...TS_PRELUDE,
      'export async function POST(req: Request): Promise<Response> {',
      '  const box = new Holder("req", ExecMode.Strict);',
      '  const { userId } = await req.json();',
      '  await prisma.account.update({ where: { id: userId }, data: { tag: box.x } });',
      '  return Response.json({ ok: true });',
      '}',
    ];
    const parsed = parseFileToEstree('app/api/accounts/route.ts', badLines.join('\n'));
    assert.equal(parsed.ok, true);
    const handlers = collectRouteHandlers(parsed.ast, 'app/api/accounts/route.ts');
    assert.equal(handlers.length, 1);
    assert.equal(handlers[0].line, lineOf(badLines, 'export async function POST'));
    const dbWrite = findDbWriteCall(handlers[0].fn);
    assert.equal(dbWrite.line, lineOf(badLines, 'prisma.account.update'));

    const badScan = withTempProject({ 'app/api/accounts/route.ts': badLines.join('\n') }, (root) => analyzeAiAppDirectory(root));
    assert.equal(badScan.notChecked.length, 0);
    const authFinding = badScan.findings.find((f) => f.ruleId === 'ai-app:missing-api-auth');
    assert.ok(authFinding);
    assert.equal(authFinding.line, lineOf(badLines, 'export async function POST'));

    const safeLines = [
      ...TS_PRELUDE,
      'export async function POST(req: Request): Promise<Response> {',
      '  const session = await getServerSession();',
      '  if (!session?.user) return Response.json({ error: "unauth" }, { status: 401 });',
      '  await prisma.account.update({ where: { id: session.user.id }, data: { active: true } });',
      '  return Response.json({ ok: true });',
      '}',
    ];
    const safeScan = withTempProject({ 'app/api/accounts/route.ts': safeLines.join('\n') }, (root) => analyzeAiAppDirectory(root));
    assert.equal(safeScan.notChecked.length, 0);
    assert.equal(safeScan.findings.length, 0);

    const broken = parseFileToEstree('app/api/broken/route.ts', 'enum Broken { A = 1\nexport async function POST(req: Request {');
    assert.equal(broken.ok, false);
    assert.equal(broken.ast, null);
  });

  it('3. npm-import-extractor CONTROL PAIR: enum/namespace/param-props exact lines, clean control, and fail-closed broken TS', () => {
    const posLines = [
      ...TS_PRELUDE,
      'import { merge } from "lodash";',
      'import pkg from "chalk";',
      'const { bold } = pkg;',
      'const obj = { bold };',
      'const cjs = require("ms");',
      'export const out = merge(obj, { ttl: cjs("1m"), ver: RuntimeMeta.version });',
      'export { merge };',
    ];
    const pos = withTempProject({ 'src/service.ts': posLines.join('\n') }, (root) => extractProjectImports(root));
    assert.equal(pos.ok, true);
    assert.deepEqual(pos.unparsedFiles, []);
    assert.equal(pos.scannedFiles, 1);
    const lodashLoc = pos.packages.get('lodash').locations.find((l) => l.kind === 'named' && l.exportName === 'merge');
    const chalkDef = pos.packages.get('chalk').locations.find((l) => l.kind === 'default');
    const chalkDestr = pos.packages.get('chalk').locations.find((l) => l.kind === 'member-destructure' && l.exportName === 'bold');
    const msLoc = pos.packages.get('ms').locations.find((l) => l.kind === 'require');
    assert.equal(lodashLoc.line, lineOf(posLines, 'from "lodash"'));
    assert.equal(chalkDef.line, lineOf(posLines, 'from "chalk"'));
    assert.equal(chalkDestr.line, lineOf(posLines, 'const { bold } = pkg'));
    assert.equal(msLoc.line, lineOf(posLines, 'require("ms")'));

    const cleanLines = [...TS_PRELUDE, 'import path from "node:path";', 'export const base = path.basename("a");'];
    const clean = withTempProject({ 'src/clean.ts': cleanLines.join('\n') }, (root) => extractProjectImports(root));
    assert.deepEqual(clean.unparsedFiles, []);
    assert.equal(clean.packages.size, 0);

    const broken = withTempProject({ 'src/bad.ts': 'enum Broken { A = 1\nimport { x } from "lodash"; function bad( {' }, (root) => extractProjectImports(root));
    assert.equal(broken.scannedFiles, 0);
    assert.equal(broken.unparsedFiles.length, 1);
    assert.equal(broken.unparsedFiles[0].file, 'src/bad.ts');
  });

  it('4. sentry-consent-gate CONTROL PAIR: enum/namespace/param-props exact lines, clean control, and fail-closed broken TS', () => {
    const badLines = [
      ...TS_PRELUDE,
      'import * as Sentry from "@sentry/nextjs";',
      'const sendDefaultPii = true;',
      'Sentry.init({',
      '  sendDefaultPii,',
      '  replaysSessionSampleRate: 0.25,',
      '  integrations: [Sentry.replayIntegration()],',
      '});',
    ];
    const bad = auditSentryConfigSource('website/instrumentation-client.ts', badLines.join('\n'));
    assert.deepEqual([bad.status, bad.checked, bad.unparsed], ['BLOCKED', true, false]);
    const pii = bad.findings.find((f) => f.rule === 'security:sentry-unconditional-send-default-pii');
    const rate = bad.findings.find((f) => f.rule === 'security:sentry-unconditional-replay-sample-rate');
    const intg = bad.findings.find((f) => f.rule === 'security:sentry-unconditional-replay-integration');
    assert.equal(pii.line, lineOf(badLines, '  sendDefaultPii,'));
    assert.equal(rate.line, lineOf(badLines, 'replaysSessionSampleRate: 0.25'));
    assert.equal(intg.line, lineOf(badLines, 'Sentry.replayIntegration()'));

    const safeLines = [
      ...TS_PRELUDE,
      'import * as Sentry from "@sentry/nextjs";',
      'const consent = evaluateTelemetryConsent(record);',
      'Sentry.init({',
      '  sendDefaultPii: false,',
      '  replaysSessionSampleRate: consent.replayEnabled ? 0.1 : 0,',
      '  integrations: consent.replayEnabled ? [Sentry.replayIntegration()] : [],',
      '});',
    ];
    const safe = auditSentryConfigSource('website/instrumentation-client.ts', safeLines.join('\n'));
    assert.deepEqual([safe.status, safe.checked, safe.unparsed, safe.findings], ['PASSED', true, false, []]);

    const broken = auditSentryConfigSource('website/instrumentation-client.ts', 'enum Broken { A = 1\nSentry.init({ sendDefaultPii: true');
    assert.deepEqual([broken.status, broken.checked, broken.unparsed, broken.findings], ['NOT CHECKED', false, true, []]);
  });

  it('5. SHARED AST NODES & LOCS: shorthand { prop }, destructuring, import/export specifiers never double-remap', () => {
    const lines = [
      ...TS_PRELUDE,
      'import { alpha } from "demo-pkg";',
      'const prop = alpha;',
      'const obj = { prop };',
      'const { prop: renamed } = obj;',
      'const { y } = { y: renamed };',
      'export { alpha };',
    ];
    const parsed = parseFileToEstree('src/shared.ts', lines.join('\n'));
    assert.equal(parsed.ok, true);
    const body = parsed.ast.body;

    const impDecl = body.find((s) => s.type === 'ImportDeclaration');
    const impSpec = impDecl.specifiers[0];
    const impLine = lineOf(lines, 'import { alpha }');
    assert.deepEqual(impSpec.imported.loc.start, { line: impLine, column: lines[impLine - 1].indexOf('alpha') });
    assert.deepEqual(impSpec.local.loc.start, { line: impLine, column: lines[impLine - 1].indexOf('alpha') });

    const objDecl = body.find((s) => s.type === 'VariableDeclaration' && s.declarations[0].id.name === 'obj');
    const objProp = objDecl.declarations[0].init.properties[0];
    const objLine = lineOf(lines, 'const obj = { prop }');
    assert.deepEqual(objProp.key.loc.start, { line: objLine, column: lines[objLine - 1].indexOf('prop') });
    assert.deepEqual(objProp.value.loc.start, { line: objLine, column: lines[objLine - 1].indexOf('prop') });

    const destrDecl = body.find((s) => s.type === 'VariableDeclaration' && s.declarations[0].id.type === 'ObjectPattern' && s.declarations[0].id.properties[0].key.name === 'y');
    const patProp = destrDecl.declarations[0].id.properties[0];
    const destrLine = lineOf(lines, 'const { y } =');
    assert.deepEqual(patProp.key.loc.start, { line: destrLine, column: lines[destrLine - 1].indexOf('y') });
    assert.deepEqual(patProp.value.loc.start, { line: destrLine, column: lines[destrLine - 1].indexOf('y') });

    const expDecl = body.find((s) => s.type === 'ExportNamedDeclaration' && s.specifiers && s.specifiers.length > 0);
    const expSpec = expDecl.specifiers[0];
    const expLine = lineOf(lines, 'export { alpha }');
    assert.deepEqual(expSpec.local.loc.start, { line: expLine, column: lines[expLine - 1].indexOf('alpha') });
    assert.deepEqual(expSpec.exported.loc.start, { line: expLine, column: lines[expLine - 1].indexOf('alpha') });
  });

  it('6. UTF-8 BOM (\\uFEFF) ON LINE 1: exact line & column mapping across strip and transform modes on all 4 analyzers', () => {
    const bomStripSrc = '\uFEFFexport const x: number = 1;\nexport async function POST(req: Request) { await prisma.item.create({ data: {} }); }';
    const parsedStrip = parseFileToEstree('app/api/bom-strip/route.ts', bomStripSrc);
    assert.equal(parsedStrip.ok, true);
    assert.deepEqual(parsedStrip.ast.body[0].loc.start, { line: 1, column: 1 });
    assert.equal(parsedStrip.ast.body[1].loc.start.line, 2);

    const bomTransformLines = [
      '\uFEFFenum BomMode { On = 1 }',
      'class BomBox { constructor(public readonly v: number) {} }',
      'import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";',
      'import * as Sentry from "@sentry/nextjs";',
      'export async function POST(req: Request) { await prisma.item.create({ data: { v: BomMode.On, s: Boolean(McpServer) } }); }',
      'Sentry.init({ sendDefaultPii: true });',
    ];
    const bomSrc = bomTransformLines.join('\n');

    const inv = inventoryAiAssets([{ path: 'src/bom.ts', content: bomSrc }]);
    assert.deepEqual(inv.notChecked, []);
    assert.equal(inv.sdkImports.length, 1);
    assert.equal(inv.sdkImports[0].line, lineOf(bomTransformLines, '@modelcontextprotocol/sdk'));

    const appAst = parseFileToEstree('app/api/bom/route.ts', bomSrc);
    assert.equal(appAst.ok, true);
    assert.equal(appAst.ast.body[0].loc.start.line, 1);
    assert.equal(appAst.ast.body[0].loc.start.column, 1);
    const appHandlers = collectRouteHandlers(appAst.ast, 'app/api/bom/route.ts');
    assert.equal(appHandlers[0].line, lineOf(bomTransformLines, 'export async function POST'));

    const imp = withTempProject({ 'src/bom.ts': bomSrc }, (root) => extractProjectImports(root));
    assert.deepEqual(imp.unparsedFiles, []);
    assert.equal(imp.packages.get('@modelcontextprotocol/sdk').locations[0].line, lineOf(bomTransformLines, '@modelcontextprotocol/sdk'));

    const sentry = auditSentryConfigSource('website/instrumentation-client.ts', bomSrc);
    assert.equal(sentry.status, 'BLOCKED');
    assert.equal(sentry.findings[0].line, lineOf(bomTransformLines, 'sendDefaultPii: true'));
  });

  it('7. PURE .JS FAST PATH UNCHANGED: all 4 analyzers preserve exact JS detection, clean controls, and fail-closed errors', () => {
    const jsInv = inventoryAiAssets([{ path: 'src/a.js', content: 'const lc = require("langchain");\nmodule.exports = lc;\n' }]);
    assert.deepEqual(jsInv.notChecked, []);
    assert.equal(jsInv.sdkImports[0].line, 1);

    const jsApp = parseFileToEstree('app/api/a/route.js', 'export async function POST(req) {\n  await prisma.user.create({ data: {} });\n}\n');
    assert.equal(jsApp.ok, true);
    assert.equal(collectRouteHandlers(jsApp.ast, 'app/api/a/route.js')[0].line, 1);

    const jsImp = withTempProject({ 'src/a.js': 'const { pick } = require("lodash");\nmodule.exports = pick;\n' }, (root) => extractProjectImports(root));
    assert.deepEqual(jsImp.unparsedFiles, []);
    assert.equal(jsImp.packages.get('lodash').locations[0].line, 1);

    const jsSentry = auditSentryConfigSource('sentry.client.config.js', 'Sentry.init({\n  sendDefaultPii: true,\n});\n');
    assert.equal(jsSentry.status, 'BLOCKED');
    assert.equal(jsSentry.findings[0].line, 2);

    assert.equal(inventoryAiAssets([{ path: 'src/bad.js', content: 'function ( {' }]).notChecked.length, 1);
    assert.equal(parseFileToEstree('src/bad.js', 'function ( {').ok, false);
    assert.equal(withTempProject({ 'src/bad.js': 'function ( {' }, (r) => extractProjectImports(r)).unparsedFiles.length, 1);
    assert.equal(auditSentryConfigSource('sentry.client.config.js', 'Sentry.init({').status, 'NOT CHECKED');
  });
});
