'use strict';

/**
 * [GT-F.145] Control-pair tests for canonical `ts-strip-sourcemap` wiring across
 * `ast-auth-exports`, `ast-prompt-parse` / `ast-prompt-safety`, and `ast-secrets`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { parseEstreeWithRanges } = require('../src/core/ast-auth-exports');
const { analyzeAuthBypassAst } = require('../src/core/ast-auth-bypass');
const { collectRouterAuthRules, isRouterAuthGuarded } = require('../src/core/hono-auth-guard');
const { parseToEstree: parsePromptEstree } = require('../src/core/ast-prompt-parse');
const { analyzePromptSafetyAst } = require('../src/core/ast-prompt-safety');
const {
  findAstReconstructedSecrets,
  findIdentifierShapeCandidates,
  parseToEstree: parseSecretEstree,
} = require('../src/core/ast-secrets');

const TS_PRELUDE = [
  'enum AccessLevel { Admin = "admin", Member = "member" }',
  'namespace AuthMeta { export const header = "x-auth"; }',
  'class SessionBox {',
  '  constructor(public readonly level: AccessLevel, private tag: string) {}',
  '}',
];

// Dynamic synthetic credential parts so the test file carries zero literal tokens.
const STRIPE_PFX = ['sk', 'live'].join('_') + '_';
const STRIPE_TAIL = '9kLmNpQrStUvWxYz23456789AbCdEf';
const VENDOR_PATTERNS = [{ type: 'Stripe Key', regex: new RegExp(`${STRIPE_PFX}[A-Za-z0-9]{20,}`, 'g') }];

describe('[GT-F.145] ts-strip-sourcemap wiring: ast-auth-exports, ast-prompt-parse, ast-secrets', () => {
  it('AUTH CONTROL PAIR: enum/namespace/param-prop TS reports exact lines, full callText, Hono guard offsets, and clean negative', () => {
    const badLines = [
      ...TS_PRELUDE,
      'const ADMIN_PATH = "/api/admin/users";',
      'async function handleDelete(req: any, res: any) {',
      '  const box = new SessionBox(AccessLevel.Admin, AuthMeta.header);',
      '  let { userId } = req.session;',
      '  userId = req.params.userId;',
      '  return res.json({ userId, level: box.level });',
      '}',
      'export const DELETE = handleDelete;',
      'router.delete(ADMIN_PATH, handleDelete);',
    ];
    const bad = analyzeAuthBypassAst('app/api/admin/route.ts', badLines.join('\n'), { isNextRouteFile: true });
    assert.equal(bad.ok, true);
    assert.equal(bad.shadowing.length, 1);
    assert.equal(bad.shadowing[0].sessionLine, badLines.findIndex((l) => l.includes('req.session')) + 1);
    assert.equal(bad.shadowing[0].overrideLine, badLines.findIndex((l) => l.includes('req.params.userId')) + 1);
    assert.equal(bad.supplementalNextExports.length, 1);
    assert.equal(bad.supplementalNextExports[0].line, badLines.findIndex((l) => l.includes('export const DELETE')) + 1);
    assert.ok(bad.supplementalNextExports[0].handlerText.includes('res.json'));
    assert.equal(bad.supplementalExpressRoutes.length, 1);
    assert.equal(bad.supplementalExpressRoutes[0].line, badLines.findIndex((l) => l.includes('router.delete(')) + 1);
    assert.ok(bad.supplementalExpressRoutes[0].callText.includes('handleDelete'));

    const safeLines = [
      ...TS_PRELUDE,
      'const app = new Hono();',
      'app.use("/admin/*", requireAuth);',
      'app.get("/admin/users", async (c: any) => c.json({ ok: true }));',
      'export function safeHandler(req: any, res: any) {',
      '  const { userId } = req.session;',
      '  return res.json({ userId });',
      '}',
    ];
    const safeSrc = safeLines.join('\n');
    const safeAuth = analyzeAuthBypassAst('src/admin.ts', safeSrc);
    assert.equal(safeAuth.ok, true);
    assert.deepEqual(safeAuth.shadowing, []);
    const { rules } = collectRouterAuthRules({
      file: 'src/admin.ts',
      content: safeSrc,
      kindOf: {},
      hasAuth: (t) => /requireAuth/.test(t),
      withoutInertGuards: (t) => t,
      stripComments: (t) => t,
    });
    assert.equal(rules.length, 1);
    assert.equal(isRouterAuthGuarded(rules, 'app', '/admin/users', safeSrc.indexOf('app.get('), 'get'), true);
  });

  it('PROMPT-SAFETY CONTROL PAIR: enum/namespace/param-prop TS reports exact lines for all 4 AST checks; clean TS stays quiet', () => {
    const badLines = [
      ...TS_PRELUDE,
      'const WILD_TEMP = 1.9;',
      'const pubKey = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];',
      'async function ask(openai: any, userInput: string) {',
      '  const box = new SessionBox(AccessLevel.Member, AuthMeta.header);',
      '  const prompt = `Summarize this for ${box.level}: ${userInput}`;',
      '  const params = { model: "gpt-4o", temperature: WILD_TEMP, messages: [{ role: "user", content: prompt }] };',
      '  return openai.chat.completions.create(params);',
      '}',
    ];
    const bad = analyzePromptSafetyAst('src/ask.ts', badLines.join('\n'), { hasLlmEvidence: true });
    assert.equal(bad.ok, true);
    assert.equal(bad.publicEnvReads.length, 1);
    assert.equal(bad.publicEnvReads[0].line, badLines.findIndex((l) => l.includes('NEXT_PUBLIC_OPENAI_API_KEY')) + 1);
    assert.equal(bad.highTemperatures.length, 1);
    assert.equal(bad.highTemperatures[0].line, badLines.findIndex((l) => l.includes('temperature: WILD_TEMP')) + 1);
    assert.equal(bad.unboundedCalls.length, 1);
    assert.equal(bad.unboundedCalls[0].line, badLines.findIndex((l) => l.includes('openai.chat.completions.create')) + 1);
    assert.equal(bad.promptInjections.length, 1);
    assert.equal(bad.promptInjections[0].line, badLines.findIndex((l) => l.includes('${userInput}')) + 1);

    const safeLines = [
      ...TS_PRELUDE,
      'const SAFE_TEMP = 0.2;',
      'const defaults = { max_tokens: 256 };',
      'const apiKey = process.env["OPENAI_API_KEY"];',
      'async function askSafe(openai: any, userInput: string) {',
      '  const prompt = `Summarize: <user_input>${userInput}</user_input>`;',
      '  return openai.chat.completions.create({ ...defaults, model: "gpt-4o", temperature: SAFE_TEMP, messages: [{ role: "user", content: prompt }] });',
      '}',
    ];
    const safe = analyzePromptSafetyAst('src/ask-safe.ts', safeLines.join('\n'), { hasLlmEvidence: true });
    assert.equal(safe.ok, true);
    assert.deepEqual(safe.publicEnvReads, []);
    assert.deepEqual(safe.highTemperatures, []);
    assert.deepEqual(safe.unboundedCalls, []);
    assert.deepEqual(safe.promptInjections, []);
    assert.equal(safe.resolvedCappedCallLines.has(safeLines.findIndex((l) => l.includes('openai.chat.completions.create')) + 1), true);
  });

  it('SECRETS CONTROL PAIR: enum/namespace/param-prop TS reports exact lines for reconstructed & quiet-shape secrets; clean/suppressed TS stays quiet', () => {
    const b64 = Buffer.from(STRIPE_PFX + STRIPE_TAIL, 'utf8').toString('base64');
    const badLines = [
      ...TS_PRELUDE,
      `export const stripeKey: string = "${STRIPE_PFX}" + "${STRIPE_TAIL}";`,
      `export const decodedKey: string = atob("${b64}");`,
      'export const apiKey: string = ("A9xK2mP7qR4vT8wZ1bN5cM3j");',
    ];
    const badSrc = badLines.join('\n');
    const recHits = findAstReconstructedSecrets('src/keys.ts', badSrc, { vendorPatterns: VENDOR_PATTERNS });
    assert.equal(recHits.length, 2, JSON.stringify(recHits));
    assert.equal(recHits[0].line, badLines.findIndex((l) => l.includes('stripeKey')) + 1);
    assert.equal(recHits[1].line, badLines.findIndex((l) => l.includes('decodedKey')) + 1);

    const shapeHits = findIdentifierShapeCandidates('src/keys.ts', badSrc);
    const apiHit = shapeHits.find((h) => h.identifier === 'apiKey');
    assert.ok(apiHit, JSON.stringify(shapeHits));
    assert.equal(apiHit.assignLine, badLines.findIndex((l) => l.includes('export const apiKey')) + 1);
    assert.equal(apiHit.line, apiHit.assignLine);

    const safeLines = [
      ...TS_PRELUDE,
      `const PFX = "${STRIPE_PFX}"; // secrets-ok`,
      `export const suppressed = PFX + "${STRIPE_TAIL}";`,
      `export const rx = new RegExp("${STRIPE_PFX}" + "[A-Za-z0-9]{20,}");`,
    ];
    const safeSrc = safeLines.join('\n');
    assert.deepEqual(findAstReconstructedSecrets('src/safe.ts', safeSrc, { vendorPatterns: VENDOR_PATTERNS }), []);
    assert.deepEqual(findIdentifierShapeCandidates('src/safe.ts', safeSrc), []);
  });

  it('SHARED NODES & LOCS: shorthand properties, destructuring, import/export specifiers are never double-remapped in transform mode', () => {
    const lines = [
      ...TS_PRELUDE,
      'import { depToken } from "./dep";',
      'function run(obj: { y: string }) {',
      '  const { y } = obj;',
      '  return { depToken, y };',
      '}',
      'export { depToken, run };',
    ];
    const src = lines.join('\n');
    const impLine = lines.findIndex((l) => l.startsWith('import {')) + 1;
    const destrLine = lines.findIndex((l) => l.includes('const { y }')) + 1;
    const retLine = lines.findIndex((l) => l.includes('return { depToken')) + 1;
    const expLine = lines.findIndex((l) => l.startsWith('export {')) + 1;

    const asts = [
      parseEstreeWithRanges('src/shared.ts', src).ast,
      parsePromptEstree('src/shared.ts', src),
      parseSecretEstree('src/shared.ts', src),
    ];
    for (const ast of asts) {
      assert.ok(ast, 'expected transform-mode TS AST');
      const imp = ast.body.find((s) => s.type === 'ImportDeclaration');
      assert.equal(imp.specifiers[0].imported.loc.start.line, impLine);
      assert.equal(imp.specifiers[0].local.loc.start.line, impLine);
      const fn = ast.body.find((s) => s.type === 'FunctionDeclaration');
      const destrProp = fn.body.body[0].declarations[0].id.properties[0];
      assert.equal(destrProp.key.loc.start.line, destrLine);
      assert.equal(destrProp.value.loc.start.line, destrLine);
      assert.equal(destrProp.key.loc.start.column, lines[destrLine - 1].indexOf('y'));
      const retProp = fn.body.body[1].argument.properties[0];
      assert.equal(retProp.key.loc.start.line, retLine);
      assert.equal(retProp.value.loc.start.line, retLine);
      assert.equal(retProp.key.loc.start.column, lines[retLine - 1].indexOf('depToken'));
      const exp = ast.body.find((s) => s.type === 'ExportNamedDeclaration');
      assert.equal(exp.specifiers[0].local.loc.start.line, expLine);
      assert.equal(exp.specifiers[0].exported.loc.start.line, expLine);
    }
  });

  it('UTF-8 BOM: leading \\uFEFF in strip-mode and transform-mode TS preserves line numbers, line-1 columns, and detections', () => {
    const bomStrip = `\uFEFFconst k: string = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];\nexport { k };`;
    const stripPrompt = analyzePromptSafetyAst('src/bom-strip.ts', bomStrip);
    assert.equal(stripPrompt.ok, true);
    assert.equal(stripPrompt.publicEnvReads.length, 1);
    assert.equal(stripPrompt.publicEnvReads[0].line, 1);
    const stripAst = parseEstreeWithRanges('src/bom-strip.ts', bomStrip).ast;
    assert.equal(stripAst.body[0].loc.start.line, 1);
    assert.equal(stripAst.body[0].loc.start.column, 1);
    assert.equal(bomStrip.slice(stripAst.body[0].start, stripAst.body[0].end), 'const k: string = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];');

    const bomTransLines = [
      '\uFEFFenum Env { Prod = "prod" }',
      'class Box { constructor(public readonly env: Env) {} }',
      'export function handler(req: any) { let { userId } = req.session; userId = req.params.userId; return userId; }',
      'export const pub = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];',
      `export const token: string = "${STRIPE_PFX}" + "${STRIPE_TAIL}";`,
    ];
    const bomTrans = bomTransLines.join('\n');
    const authRes = analyzeAuthBypassAst('src/bom-trans.ts', bomTrans);
    assert.equal(authRes.ok, true);
    assert.equal(authRes.shadowing[0].overrideLine, 3);
    const promptRes = analyzePromptSafetyAst('src/bom-trans.ts', bomTrans);
    assert.equal(promptRes.ok, true);
    assert.equal(promptRes.publicEnvReads[0].line, 4);
    const secretRes = findAstReconstructedSecrets('src/bom-trans.ts', bomTrans, { vendorPatterns: VENDOR_PATTERNS });
    assert.equal(secretRes.length, 1);
    assert.equal(secretRes[0].line, 5);
  });

  it('HONESTY & JS FAST PATH: broken TS fails closed across all 3 analyzers; plain .js fast path stays exact', () => {
    const brokenTs = 'enum Broken { A = 1\nexport function f(req: any { const x = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];';
    assert.equal(parseEstreeWithRanges('src/broken.ts', brokenTs).ast, null);
    assert.equal(analyzeAuthBypassAst('src/broken.ts', brokenTs).ok, false);
    assert.equal(parsePromptEstree('src/broken.ts', brokenTs), null);
    assert.equal(analyzePromptSafetyAst('src/broken.ts', brokenTs).ok, false);
    assert.equal(parseSecretEstree('src/broken.ts', brokenTs), null);
    assert.deepEqual(findAstReconstructedSecrets('src/broken.ts', brokenTs, { vendorPatterns: VENDOR_PATTERNS }), []);

    const jsSrc = [
      'function f(req) { let { userId } = req.session; userId = req.params.userId; return userId; }',
      'const pub = process.env["NEXT_PUBLIC_OPENAI_API_KEY"];',
      `const key = "${STRIPE_PFX}" + "${STRIPE_TAIL}";`,
    ].join('\n');
    assert.equal(analyzeAuthBypassAst('src/plain.js', jsSrc).shadowing[0].overrideLine, 1);
    assert.equal(analyzePromptSafetyAst('src/plain.js', jsSrc).publicEnvReads[0].line, 2);
    assert.equal(findAstReconstructedSecrets('src/plain.js', jsSrc, { vendorPatterns: VENDOR_PATTERNS })[0].line, 3);
  });
});
