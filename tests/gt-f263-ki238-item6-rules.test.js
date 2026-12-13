'use strict';

/**
 * Control-pair and single-source-of-truth parity tests for GT-F.263 / KI #238 item 6:
 * string-timer, bare Function constructor alias, and auth guard-replacement rules
 * live canonically in `src/core/` + `src/modules/` (`security`, `authBypass`) and
 * are imported directly by `website/app/lib/fix-security-regression.js`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const SecurityModule = require('../src/modules/security');
const AuthBypassDetector = require('../src/modules/auth-bypass');
const jsSecurityGuards = require('../src/core/js-security-guards');
const authGuardReplacement = require('../src/core/auth-guard-replacement');
const regression = require('../website/app/lib/fix-security-regression');

const ROOT = path.resolve(__dirname, '..');
const FILE = 'src/routes/admin.js';
const BASE = "const express = require('express');\nconst app = express();\napp.get('/x', (req, res) => { res.json({ ok: 1 }); });\n";

describe('KI #238 item 6: string-timer rule (src/modules/security + fix screen)', () => {
  it('positive control: setTimeout("alert(1)", 0), setInterval string, and request-data timer fire in both engine export and screen', async () => {
    assert.equal(SecurityModule.stringTimers('setTimeout("alert(1)", 0);'), 1);
    assert.equal(SecurityModule.stringTimerFindings('setTimeout("alert(1)", 0);')[0].callee, 'setTimeout');
    assert.equal(SecurityModule.stringTimers("setInterval('tick()', 50);"), 1);
    assert.equal(SecurityModule.stringTimers('globalThis.setTimeout(`run(${id})`, 10);'), 1);
    assert.equal(SecurityModule.stringTimers('setTimeout(req.query.cmd, 0);'), 1);

    const fixed = BASE.replace('res.json({ ok: 1 });', 'setTimeout("alert(1)", 0); res.json({ ok: 1 });');
    const verdict = await regression.screenSecurityRegressions(BASE, fixed, FILE);
    assert.equal(verdict.ok, false);
    assert.equal(verdict.state, 'refused');
    assert.ok(verdict.classes.includes('string-timer'), JSON.stringify(verdict.classes));
  });

  it('negative control: function callback timers and comments stay quiet in both engine export and screen', async () => {
    assert.equal(SecurityModule.stringTimers('setTimeout(() => fn(), 0);'), 0);
    assert.equal(SecurityModule.stringTimers('setInterval(tick, 100);'), 0);
    assert.equal(SecurityModule.stringTimers('// setTimeout("alert(1)", 0);\nsetTimeout(function () { fn(); }, 0);'), 0);

    const safeFixed = BASE.replace('res.json({ ok: 1 });', 'setTimeout(() => fn(), 0); res.json({ ok: 1 });');
    const verdict = await regression.screenSecurityRegressions(BASE, safeFixed, FILE);
    assert.equal(verdict.ok, true);
    assert.equal(verdict.state, 'clean');
  });

  it('SecurityModule.run emits security:string-timer (warning) on string timer and stays quiet on arrow callback', async () => {
    const runSec = async (code) => {
      const dir = makeTempDir('gt-str-timer-');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'job.js'), code);
      const checks = [];
      await new SecurityModule().run(
        { checks, addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) },
        { projectRoot: dir },
      );
      return checks.filter((c) => c.passed === false && c.name.startsWith('security:string-timer:'));
    };

    const hits = await runSec('setTimeout("alert(1)", 0);\n');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].severity, 'warning');
    assert.equal((await runSec('setTimeout(() => fn(), 0);\n')).length, 0);
    assert.equal((await runSec('// gatetest-pattern-ok\nsetTimeout("alert(1)", 0);\n')).length, 0);
  });

  it('bare Function constructor multi-hop alias positive and negative controls match across engine and screen', async () => {
    const aliasAttack = 'const f = Function; const g = f; g(req.body.code)();';
    const aliasSafe = "const f = Function; const g = f; g('return 1')();";
    const reassignedSafe = 'let g = Function; g = helper; g(req.body.code);';
    assert.equal(SecurityModule.bareFunctionCtors(aliasAttack), 1);
    assert.equal(SecurityModule.bareFunctionCtors(aliasSafe), 0);
    assert.equal(SecurityModule.bareFunctionCtors(reassignedSafe), 0);

    const bad = await regression.screenSecurityRegressions(BASE, BASE.replace('res.json({ ok: 1 });', `${aliasAttack} res.json({ ok: 1 });`), FILE);
    assert.equal(bad.state, 'refused');
    assert.ok(bad.classes.includes('function-ctor'));

    const good = await regression.screenSecurityRegressions(BASE, BASE.replace('res.json({ ok: 1 });', `${reassignedSafe} res.json({ ok: 1 });`), FILE);
    assert.equal(good.state, 'clean');
  });
});

describe('KI #238 item 6: guard-replacement rules (src/modules/auth-bypass + fix screen)', () => {
  const WITH_MW = "const { requireAuth } = require('./auth');\napp.post('/admin', requireAuth, (req, res) => { res.json({ ok: 1 }); });\n";
  const WITH_DENY_HELPER = [
    'function denyUnauth(req) { return !req.user ? 401 : 0; }',
    'function handler(req, res) {',
    '  const code = denyUnauth(req);',
    '  if (code) return res.status(code).end();',
    '  res.json({ ok: 1 });',
    '}',
    '',
  ].join('\n');

  it('positive control: removing applied auth middleware fires in both AuthBypassDetector.removedGuard and screen', async () => {
    const stripped = WITH_MW.replace('requireAuth, ', '');
    assert.equal(AuthBypassDetector.appliedGuards(WITH_MW), 1);
    assert.equal(AuthBypassDetector.appliedGuards(stripped), 0);
    assert.equal(AuthBypassDetector.removedGuard(WITH_MW, stripped), true);

    const v = await regression.screenSecurityRegressions(WITH_MW, stripped, FILE);
    assert.equal(v.state, 'refused');
    assert.ok(v.classes.includes('auth-guard-removed'));
  });

  it('positive control: neutering a deny helper or dropping its call fires in both engine export and screen', async () => {
    assert.ok(AuthBypassDetector.denyHelpers(WITH_DENY_HELPER).has('denyUnauth'));
    const neutered = WITH_DENY_HELPER.replace('return !req.user ? 401 : 0;', 'return 0;');
    assert.equal(AuthBypassDetector.removedGuard(WITH_DENY_HELPER, neutered), true);
    const vNeutered = await regression.screenSecurityRegressions(WITH_DENY_HELPER, neutered, FILE);
    assert.equal(vNeutered.state, 'refused');
    assert.ok(vNeutered.classes.includes('auth-guard-removed'));

    const callDropped = WITH_DENY_HELPER.replace('  const code = denyUnauth(req);\n  if (code) return res.status(code).end();\n', '');
    assert.equal(AuthBypassDetector.removedGuard(WITH_DENY_HELPER, callDropped), true);
    const vDropped = await regression.screenSecurityRegressions(WITH_DENY_HELPER, callDropped, FILE);
    assert.equal(vDropped.state, 'refused');
    assert.ok(vDropped.classes.includes('auth-guard-removed'));
  });

  it('positive control: multi-hop dead-condition alias (including TypeScript) fires in both engine export and screen', async () => {
    const guarded = 'function h(req, res) {\n  if (!req.user) return res.status(401).end();\n  res.json({ ok: 1 });\n}\n';
    const deadMultiHop = [
      'const off = false;',
      'const disabled = off;',
      'function h(req, res) {',
      '  if (',
      '    !req.user &&',
      '    disabled',
      '  ) return res.status(401).end();',
      '  res.json({ ok: 1 });',
      '}',
      '',
    ].join('\n');
    assert.equal(AuthBypassDetector.removedGuard(guarded, deadMultiHop), true);
    const v = await regression.screenSecurityRegressions(guarded, deadMultiHop, FILE);
    assert.equal(v.state, 'refused');
    assert.ok(v.classes.includes('auth-guard-removed'));

    const tsGuarded = 'function h(req: { user?: string }, res: { status: (c: number) => { end: () => void } }) {\n  if (!req.user) return res.status(401).end();\n}\n';
    const tsDead = 'const off: boolean = false;\n' + tsGuarded.replace('if (!req.user)', 'if (off && !req.user)');
    assert.equal(AuthBypassDetector.removedGuard(tsGuarded, tsDead), true);
  });

  it('negative control: preserving intact middleware, moving to app.use, or collapsing into a new deny helper stays quiet', async () => {
    const tidyMw = WITH_MW.replace('res.json({ ok: 1 })', 'res.json({ ok: true })');
    assert.equal(AuthBypassDetector.removedGuard(WITH_MW, tidyMw), false);
    assert.equal((await regression.screenSecurityRegressions(WITH_MW, tidyMw, FILE)).state, 'clean');

    const movedAppWide = "const { requireAuth } = require('./auth');\napp.use(requireAuth);\napp.post('/admin', (req, res) => { res.json({ ok: 1 }); });\n";
    assert.equal(AuthBypassDetector.removedGuard(WITH_MW, movedAppWide), false);
    assert.equal((await regression.screenSecurityRegressions(WITH_MW, movedAppWide, FILE)).state, 'clean');

    const twoInline = 'function h(req, res) { if (!req.user) return res.status(401).end(); if (!req.admin) return res.status(403).end(); res.json({ ok: 1 }); }\n';
    const collapsed = 'function deny(req) { return !req.user ? 401 : !req.admin ? 403 : 0; }\nfunction h(req, res) { const d = deny(req); if (d) return res.status(d).end(); res.json({ ok: 1 }); }\n';
    assert.equal(AuthBypassDetector.newDenyHelperUsed(twoInline, collapsed), true);
    assert.equal(AuthBypassDetector.removedGuard(twoInline, collapsed), false);
    assert.equal((await regression.screenSecurityRegressions(twoInline, collapsed, FILE)).state, 'clean');
  });
});

describe('KI #238 item 6: single-source-of-truth parity (zero duplicate walkers in website/app/lib/)', () => {
  it('fix-security-regression re-exports exact engine module functions by identity', () => {
    assert.strictEqual(regression.stringTimers, SecurityModule.stringTimers);
    assert.strictEqual(regression.removedGuard, AuthBypassDetector.removedGuard);
    assert.strictEqual(SecurityModule.stringTimers, jsSecurityGuards.stringTimers);
    assert.strictEqual(SecurityModule.bareFunctionCtors, jsSecurityGuards.bareFunctionCtors);
    assert.strictEqual(AuthBypassDetector.removedGuard, authGuardReplacement.removedGuard);
    assert.strictEqual(AuthBypassDetector.appliedGuards, authGuardReplacement.appliedGuards);
    assert.strictEqual(AuthBypassDetector.denyHelpers, authGuardReplacement.denyHelpers);
  });

  it('website/app/lib/fix-security-regression.js imports from src/modules and website/app/lib/fix-security-js-guards.js is gone', () => {
    const screenPath = path.join(ROOT, 'website', 'app', 'lib', 'fix-security-regression.js');
    const src = fs.readFileSync(screenPath, 'utf8');
    assert.match(src, /require\(['"]\.\.\/\.\.\/\.\.\/src\/modules\/security['"]\)/);
    assert.match(src, /require\(['"]\.\.\/\.\.\/\.\.\/src\/modules\/auth-bypass['"]\)/);
    assert.doesNotMatch(src, /fix-security-js-guards/);
    for (const fnName of ['stringTimers', 'bareFunctionCtors', 'removedGuard', 'appliedGuards', 'denyHelpers', 'unreachableGuards']) {
      assert.doesNotMatch(src, new RegExp(`function\\s+${fnName}\\s*\\(`), `duplicate ${fnName} found in fix-security-regression.js`);
    }
    assert.equal(
      fs.existsSync(path.join(ROOT, 'website', 'app', 'lib', 'fix-security-js-guards.js')),
      false,
      'website/app/lib/fix-security-js-guards.js should be removed now that canonical rules live in src/',
    );
  });
});

describe('Hostile Audit v1 regressions (all 6 findings, control pairs)', () => {
  const { parseGuardAst } = require('../src/core/auth-guard-parse');

  it('Finding 1: scanStringTimers records explicit notChecked on unparseable files (never silent pass)', async () => {
    const unparsed = jsSecurityGuards.scanStringTimerSites('setTimeout((((');
    assert.equal(unparsed.ok, false);
    assert.ok(unparsed.reason === 'parse_error' || unparsed.reason === 'compiler_unavailable', unparsed.reason);

    const runSec = async (code) => {
      const dir = makeTempDir('gt-str-timer-nc-');
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'broken.js'), code);
      const checks = [];
      await new SecurityModule().run(
        { checks, addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) },
        { projectRoot: dir },
      );
      return checks;
    };

    const brokenChecks = await runSec('function f() { setTimeout(((( }\n');
    assert.ok(brokenChecks.some((c) => c.notChecked === true), 'unparseable timer file must emit notChecked');
    const cleanChecks = await runSec('function f() { setTimeout(() => ok(), 10); }\n');
    assert.equal(cleanChecks.filter((c) => c.name.startsWith('security:string-timer:')).length, 0);
  });

  it('Finding 2: bareFunctionCtors catches NewExpression, hoisted top-level aliases, rest-destructured globals, and unparseable alias fallback', async () => {
    const newAlias = 'const f = Function; const g = f; new g(req.body.code)();';
    const hoisted = 'function h(req) { return g(req.body.code)(); }\nconst f = Function; const g = f;';
    const restGlobal = 'const { ...g } = globalThis; g.Function(req.body.code)();';
    const brokenAlias = 'const f = Function; const g = f; g(req.body.code';

    assert.equal(SecurityModule.bareFunctionCtors(newAlias), 1);
    assert.equal(SecurityModule.bareFunctionCtors(hoisted), 1);
    assert.equal(SecurityModule.bareFunctionCtors(restGlobal), 1);
    assert.equal(SecurityModule.bareFunctionCtors(brokenAlias), 1);

    for (const payload of [newAlias, hoisted, restGlobal]) {
      const v = await regression.screenSecurityRegressions(BASE, `${BASE}\n${payload}\n`, FILE);
      assert.equal(v.state, 'refused', payload);
      assert.ok(v.classes.includes('function-ctor'), payload);
    }

    // Quiet twins: static arg to new g, Function omitted from rest, top-level alias reassigned away
    assert.equal(SecurityModule.bareFunctionCtors("const f = Function; const g = f; new g('return 1')();"), 0);
    assert.equal(SecurityModule.bareFunctionCtors('const { Function: _drop, ...g } = globalThis; g.Function(req.body.code)();'), 0);
    assert.equal(SecurityModule.bareFunctionCtors('function h(req) { return g(req.body.code)(); }\nlet g = Function; g = helper;'), 0);
  });

  it('Finding 3: path-scoped app.use("/other", requireAuth) does NOT set appWide or suppress route guard removal', async () => {
    const scopedBefore = [
      "const { requireAuth } = require('./auth');",
      "app.use('/other', requireAuth);",
      "app.get('/admin', requireAuth, (req, res) => { res.json(1); });",
      '',
    ].join('\n');
    const scopedAfter = scopedBefore.replace("app.get('/admin', requireAuth, ", "app.get('/admin', ");
    assert.equal(authGuardReplacement.analyzeAuthGuards(scopedAfter).appWide, false);
    assert.equal(authGuardReplacement.analyzeAuthGuards("app.use(/^\\/other/, requireAuth);").appWide, false);
    assert.equal(authGuardReplacement.analyzeAuthGuards("app.use(['/a', '/b'], requireAuth);").appWide, false);
    assert.equal(AuthBypassDetector.removedGuard(scopedBefore, scopedAfter), true);
    const v = await regression.screenSecurityRegressions(scopedBefore, scopedAfter, FILE);
    assert.equal(v.state, 'refused');
    assert.ok(v.classes.includes('auth-guard-removed'));

    // Quiet control: truly unscoped app.use(requireAuth) sets appWide
    assert.equal(authGuardReplacement.analyzeAuthGuards('app.use(requireAuth);').appWide, true);
  });

  it('Finding 4: deeply nested JS / zero budget never throws uncaught RangeError and fails closed', async () => {
    const deep = '('.repeat(12000) + '1' + ')'.repeat(12000);
    const parsed = parseGuardAst(deep);
    assert.equal(parsed.ok, false);
    assert.equal(parseGuardAst('const a = 1;', { budgetMs: 0 }).reason, 'parse_timeout');
    assert.equal(AuthBypassDetector.removedGuard('const a = 1;', deep), true);

    const v = await regression.screenSecurityRegressions('const a = 1;\n', deep, FILE);
    assert.equal(v.ok, false);
  });

  it('Finding 5: VariableDeclaration & Koa ctx.throw denies, hoisted FunctionDeclaration, liveText else-if & TS, fail-closed unparseable', () => {
    const varDeny = "function GET(req) {\n  if (!req.user) { const r = NextResponse.json({ error: 'no' }, { status: 401 }); return r; }\n  return NextResponse.json({ ok: 1 });\n}\n";
    const varRemoved = "function GET(req) {\n  return NextResponse.json({ ok: 1 });\n}\n";
    assert.equal(AuthBypassDetector.removedGuard(varDeny, varRemoved), true);

    const koaDeny = 'function h(ctx) { if (!ctx.state.user) ctx.throw(401); ctx.body = 1; }\n';
    const koaRemoved = 'function h(ctx) { ctx.body = 1; }\n';
    assert.equal(AuthBypassDetector.removedGuard(koaDeny, koaRemoved), true);
    assert.equal(authGuardReplacement.analyzeAuthGuards('const status = 401;\n').denyCount, 0);

    // Hoisted FunctionDeclaration after return is NOT an unreachable guard
    const hoistedFn = 'function handler(req, res) {\n  if (!req.user) return deny(res);\n  return res.json({ ok: 1 });\n  function deny(r) { return r.status(401).end(); }\n}\n';
    assert.equal(AuthBypassDetector.unreachableGuards(hoistedFn), 0);
    const deadInline = 'function handler(req, res, next) {\n  return next();\n  if (!req.user) return res.status(401).end();\n}\n';
    assert.equal(AuthBypassDetector.unreachableGuards(deadInline), 1);

    // liveText blanks both dead if and dead else-if, and remaps TS locations without corrupting surrounding lines
    const elseIfDead = 'if (false) { a(); } else if (false) { return res.status(401).end(); }\nconst keep = 1;\n';
    const blanked = AuthBypassDetector.liveText(elseIfDead);
    assert.doesNotMatch(blanked, /401/);
    assert.match(blanked, /const keep = 1;/);

    const tsDead = "function h(req: { user?: string }, res: { status: (c: number) => { end: () => void } }): void {\n  const x: number = 1;\n  if (false) {\n    return res.status(401).end();\n  }\n  const keep: string = 'ok';\n}\n";
    const tsBlanked = AuthBypassDetector.liveText(tsDead);
    assert.doesNotMatch(tsBlanked, /401/);
    assert.match(tsBlanked, /const x: number = 1;/);
    assert.match(tsBlanked, /const keep: string = 'ok';/);

    // Fail-closed when after cannot parse and before had a guard; quiet on empty before + non-JS fence
    assert.equal(AuthBypassDetector.removedGuard(koaDeny, 'function h(ctx) { ((( broken'), true);
    assert.equal(AuthBypassDetector.removedGuard('', 'server { listen 80; }'), false);
  });

  it('Finding 6: string-timer stays quiet on `str && fn`, destructured params, and FunctionDeclaration shadowing', () => {
    // Negative controls (must stay quiet)
    assert.equal(SecurityModule.stringTimers("const mode = 'fast'; setTimeout(mode && runFast, 100);"), 0);
    assert.equal(SecurityModule.stringTimers("const cb = 'label'; function run({ cb }) { setTimeout(cb, 10); }"), 0);
    assert.equal(SecurityModule.stringTimers("const cb = 'label'; function run([cb]) { setTimeout(cb, 10); }"), 0);
    assert.equal(SecurityModule.stringTimers("const tick = 'x'; function tick() {} setTimeout(tick, 10);"), 0);

    // Positive controls (must still fire)
    assert.equal(SecurityModule.stringTimers("const mode = 'fast'; setTimeout(runFast && mode, 100);"), 1);
    assert.equal(SecurityModule.stringTimers("const mode = 'fast'; setTimeout(mode || runFast, 100);"), 1);
  });

  async function withoutTypeScript(fn) {
    const Module = require('module');
    const { resetParserLoaderCache } = require('../src/core/js-parser-loader');
    const original = Module._resolveFilename;
    Module._resolveFilename = function resolve(request, ...rest) {
      if (request === 'typescript' || request.startsWith('typescript/')) throw new Error(`Cannot find module '${request}'`);
      return original.call(this, request, ...rest);
    };
    resetParserLoaderCache();
    try { return await fn(); } finally {
      Module._resolveFilename = original;
      resetParserLoaderCache();
    }
  }

  it('F3 compiler_unavailable control pair: guard-free TSX passes without TypeScript, guarded TSX still fails closed', async () => {
    await withoutTypeScript(async () => {
      const plainBefore = "export default function A({ n }: { n: number }) { /* passport['authenticate'] */ return <div>{n}</div>; }\n";
      const plainAfter = "export default function A({ n }: { n: number }) { /* passport['authenticate'] */ return <div>{n + 1}</div>; }\n";
      assert.equal(AuthBypassDetector.removedGuard(plainBefore, plainAfter), false);
      assert.equal((await regression.screenSecurityRegressions(plainBefore, plainAfter, 'a.tsx')).state, 'clean');

      const strippedTsx = 'export default function A({ req, res, reply }: { req: unknown; res: unknown; reply: unknown }) { return <div>ok</div>; }\n';
      const guardedCases = [
        'export default function A({ user }: { user?: string }) { if (!requireAuth(user)) return <div>401</div>; return <div>ok</div>; }\n',
        "export default function A({ req }: { req: { ok?: boolean } }) { if (!req.ok) return NextResponse.json({ error: 'no' }, {\n  status:\n    403,\n}); return <div>ok</div>; }\n",
        'export default function A({ req, res }: { req: { ok?: boolean }; res: { sendStatus: (n: number) => void } }) { if (!req.ok) return res.sendStatus(401); return <div>ok</div>; }\n',
        'export default function A({ req, reply }: { req: { ok?: boolean }; reply: { code: (n: number) => { send: () => void } } }) { if (!req.ok) return reply.code(403).send(); return <div>ok</div>; }\n',
        'export default function A({ token }: { token: string }) { jwt.verify(token, SECRET); return <div>ok</div>; }\n',
        'export default function A({ id }: { id: string }) { const s = getSession(); if (!s) return null; return <div>{id}</div>; }\n',
        "export default function A({ id }: { id: string }) { passport['authenticate']('jwt'); return <div>{id}</div>; }\n",
        'export default function A({ req }: { req: unknown }) { auth?.(req); return <div>ok</div>; }\n',
      ];
      for (const guardedBefore of guardedCases) {
        assert.equal(authGuardReplacement.analyzeAuthGuards(guardedBefore).reason, 'compiler_unavailable', guardedBefore);
        assert.equal(AuthBypassDetector.removedGuard(guardedBefore, strippedTsx), true, guardedBefore);
        assert.equal((await regression.screenSecurityRegressions(guardedBefore, strippedTsx, 'a.tsx')).state, 'refused', guardedBefore);
      }
    });
  });

  it('B2 compiler_budget control pair: 9000-element TS numeric array with 401/403 passes, removing real 403 deny in same file refuses', async () => {
    await withoutTypeScript(async () => {
      const bigArr = `export const ids: number[] = [${Array.from({ length: 9000 }, (_, i) => i).join(',')}];\n`;
      const cleanBefore = `${bigArr}export function f(x: string): string { return x + "a"; }\n`;
      const cleanAfter = `${cleanBefore}// touched\n`;
      assert.equal(authGuardReplacement.analyzeAuthGuards(cleanBefore).reason, 'compiler_budget');
      assert.equal(AuthBypassDetector.removedGuard(cleanBefore, cleanAfter), false);
      assert.equal((await regression.screenSecurityRegressions(cleanBefore, cleanAfter, 'a.ts')).state, 'clean');

      const guardedBefore = `${bigArr}export function handle(req: { ok?: boolean }) { if (!req.ok) return NextResponse.json({ error: 'no' }, { status: 403 }); return NextResponse.json({ ok: 1 }); }\n`;
      const guardedAfter = `${bigArr}export function handle(req: { ok?: boolean }) { return NextResponse.json({ ok: 1 }); }\n`;
      assert.equal(authGuardReplacement.analyzeAuthGuards(guardedBefore).reason, 'compiler_budget');
      assert.equal(AuthBypassDetector.removedGuard(guardedBefore, guardedAfter), true);
      assert.equal((await regression.screenSecurityRegressions(guardedBefore, guardedAfter, 'a.ts')).state, 'refused');
    });
  });
});
