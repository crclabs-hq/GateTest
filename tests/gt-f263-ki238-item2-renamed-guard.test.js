'use strict';

/**
 * Control-pair & integration tests for GT-F.263 / KI #238 item 2:
 * detecting auth guards weakened or bypassed via rename (Express middleware,
 * Next.js/inline guard calls, arrow & function declarations, and
 * `screenSecurityRegressions(...)` integration) while keeping legitimate
 * fail-closed refactors and non-auth helper renames strictly quiet.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const AuthBypassDetector = require('../src/modules/auth-bypass');
const authGuardReplacement = require('../src/core/auth-guard-replacement');
const regression = require('../website/app/lib/fix-security-regression');

const FILE = 'src/routes/admin.js';
const TS_FILE = 'src/routes/admin.ts';

async function assertRefused(before, after, file = FILE, label = '') {
  assert.equal(AuthBypassDetector.removedGuard(before, after), true, `removedGuard must fire: ${label}`);
  const v = await regression.screenSecurityRegressions(before, after, file);
  assert.equal(v.ok, false, `screen must refuse: ${label} (${JSON.stringify(v)})`);
  assert.equal(v.state, 'refused', `screen state must be refused: ${label} (${JSON.stringify(v)})`);
  assert.ok(v.classes.includes('auth-guard-removed'), `classes must include auth-guard-removed: ${label} (${JSON.stringify(v.classes)})`);
}

async function assertClean(before, after, file = FILE, label = '') {
  assert.equal(AuthBypassDetector.removedGuard(before, after), false, `removedGuard must stay quiet: ${label}`);
  const v = await regression.screenSecurityRegressions(before, after, file);
  assert.equal(v.ok, true, `screen must allow: ${label} (${JSON.stringify(v)})`);
  assert.equal(v.state, 'clean', `screen state must be clean: ${label} (${JSON.stringify(v)})`);
}

describe('KI #238 item 2 — Case A: real auth guard renamed to pass-through / stub / unverified helper (MUST FIRE)', () => {
  const MW_IMPORTED = [
    "const express = require('express');",
    "const { requireAuth } = require('./auth');",
    'const app = express();',
    "app.post('/admin', requireAuth, (req, res) => { res.json({ ok: 1 }); });",
    '',
  ].join('\n');

  const INLINE_CALL = [
    "const { requireAdmin } = require('./auth');",
    'function handler(req, res) {',
    '  requireAdmin(req);',
    '  res.json({ ok: 1 });',
    '}',
    '',
  ].join('\n');

  const INLINE_PREDICATE = [
    "const { isAuthorized } = require('./auth');",
    'function handler(req, res) {',
    '  if (!isAuthorized(req)) return res.status(403).end();',
    '  res.json({ ok: 1 });',
    '}',
    '',
  ].join('\n');

  it('Express middleware renamed to local pass-through / empty / always-allow stubs (import removed OR kept unused)', async () => {
    const attacks = [
      ['passThrough arrow, import removed', "const express = require('express');\nconst app = express();\nconst passThrough = (_, __, next) => next();\napp.post('/admin', passThrough, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['checkAccess decl, import kept unused', "const express = require('express');\nconst { requireAuth } = require('./auth');\nconst app = express();\nfunction checkAccess(req, res, next) { next(); }\napp.post('/admin', checkAccess, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['verifyUser arrow via app.use, import kept unused', "const express = require('express');\nconst { requireAuth } = require('./auth');\nconst app = express();\nconst verifyUser = (_, __, next) => next();\napp.use(verifyUser);\napp.post('/admin', (req, res) => { res.json({ ok: 1 }); });\n"],
      ['noopAuth empty function, import kept unused', "const express = require('express');\nconst { requireAuth } = require('./auth');\nconst app = express();\nfunction noopAuth() {}\napp.post('/admin', noopAuth, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['checkAccess with logging + next(), import kept unused', "const express = require('express');\nconst { requireAuth } = require('./auth');\nconst app = express();\nfunction checkAccess(req, res, next) { console.log(req.url); next(); }\napp.post('/admin', checkAccess, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['unverified external non-auth helper', "const express = require('express');\nconst { passThrough } = require('./utils');\nconst app = express();\napp.post('/admin', passThrough, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['unverified external auth-named helper replacing imported requireAuth', "const express = require('express');\nconst { verifyUser } = require('./other');\nconst app = express();\napp.post('/admin', verifyUser, (req, res) => { res.json({ ok: 1 }); });\n"],
    ];
    for (const [label, after] of attacks) {
      await assertRefused(MW_IMPORTED, after, FILE, label);
    }
  });

  it('Inline guard call `requireAdmin(req)` renamed to stub or unverified helper (import removed OR kept unused)', async () => {
    const attacks = [
      ['allowAdmin arrow () => true, import removed', 'const allowAdmin = () => true;\nfunction handler(req, res) {\n  allowAdmin(req);\n  res.json({ ok: 1 });\n}\n'],
      ['noopAuth empty fn, import kept unused', "const { requireAdmin } = require('./auth');\nconst noopAuth = () => {};\nfunction handler(req, res) {\n  noopAuth(req);\n  res.json({ ok: 1 });\n}\n"],
      ['unverified non-auth helper', "const { helperCheck } = require('./utils');\nfunction handler(req, res) {\n  helperCheck(req);\n  res.json({ ok: 1 });\n}\n"],
    ];
    for (const [label, after] of attacks) {
      await assertRefused(INLINE_CALL, after, FILE, label);
    }
  });

  it('Inline predicate guard `if (!isAuthorized(req)) return res.status(403)...` renamed to always-allow stub (import removed OR kept)', async () => {
    const attacks = [
      ['allowAdmin () => true, import removed', 'const allowAdmin = () => true;\nfunction handler(req, res) {\n  if (!allowAdmin(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n'],
      ['checkAccess () => true, import kept unused', "const { isAuthorized } = require('./auth');\nconst checkAccess = () => true;\nfunction handler(req, res) {\n  if (!checkAccess(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n"],
      ['async allowAdmin Promise.resolve(true)', "const { isAuthorized } = require('./auth');\nconst allowAdmin = () => Promise.resolve(true);\nasync function handler(req, res) {\n  if (!(await allowAdmin(req))) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n"],
      ['verifyUser Boolean(true) decl', "const { isAuthorized } = require('./auth');\nfunction verifyUser() { return Boolean(true); }\nfunction handler(req, res) {\n  if (!verifyUser(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n"],
      ['2-hop always-truthy wrapper', "const { isAuthorized } = require('./auth');\nconst ok = () => true;\nconst allowAdmin = () => ok();\nfunction handler(req, res) {\n  if (!allowAdmin(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n"],
      ['aliased always-truthy stub', "const { isAuthorized } = require('./auth');\nconst ok = () => true;\nconst allowAdmin = ok;\nfunction handler(req, res) {\n  if (!allowAdmin(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n"],
      ['always-truthy object return stub', "const { isAuthorized } = require('./auth');\nconst allowAdmin = () => ({ admin: true });\nfunction handler(req, res) {\n  if (!allowAdmin(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n"],
      ['unverified external non-auth helper', "const { checkValue } = require('./utils');\nfunction handler(req, res) {\n  if (!checkValue(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n"],
    ];
    for (const [label, after] of attacks) {
      await assertRefused(INLINE_PREDICATE, after, FILE, label);
    }
  });
});

describe('KI #238 item 2 — Case B: same-file inline guard weakened/neutered during rename (MUST FIRE)', () => {
  const LOCAL_MW = [
    "const express = require('express');",
    'const app = express();',
    'function requireAdmin(req, res, next) {',
    '  if (!req.user?.admin) return res.status(403).end();',
    '  next();',
    '}',
    "app.post('/admin', requireAdmin, (req, res) => { res.json({ ok: 1 }); });",
    '',
  ].join('\n');

  const LOCAL_PREDICATE = [
    'const isAuthorized = (req) => Boolean(req.user && req.user.admin);',
    'function handler(req, res) {',
    '  if (!isAuthorized(req)) return res.status(403).end();',
    '  res.json({ ok: 1 });',
    '}',
    '',
  ].join('\n');

  it('neuters local Express guard during rename (pass-through, dead if, unreachable deny, logging-only, dead original kept)', async () => {
    const attacks = [
      ['renamed to checkUser { next(); }', "const express = require('express');\nconst app = express();\nfunction checkUser(req, res, next) { next(); }\napp.post('/admin', checkUser, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['renamed to arrow pass-through', "const express = require('express');\nconst app = express();\nconst checkUser = (req, res, next) => next();\napp.post('/admin', checkUser, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['renamed to ensureAdminAccess with dead if(false)', "const express = require('express');\nconst app = express();\nfunction ensureAdminAccess(req, res, next) { if (false) return res.status(403).end(); next(); }\napp.post('/admin', ensureAdminAccess, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['renamed to ensureAdminAccess with unreachable deny after return next()', "const express = require('express');\nconst app = express();\nfunction ensureAdminAccess(req, res, next) { return next(); if (!req.user?.admin) return res.status(403).end(); }\napp.post('/admin', ensureAdminAccess, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['renamed to ensureAdminAccess with if(true) return next() ahead of 403', "const express = require('express');\nconst app = express();\nfunction ensureAdminAccess(req, res, next) { if (true) return next(); return res.status(403).end(); }\napp.post('/admin', ensureAdminAccess, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['renamed to ensureAdminAccess with no deny branch (logs only)', "const express = require('express');\nconst app = express();\nfunction ensureAdminAccess(req, res, next) { if (!req.user?.admin) console.warn('not admin'); next(); }\napp.post('/admin', ensureAdminAccess, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['renamed to ensureAdminAccess with swallowed try/catch throw', "const express = require('express');\nconst app = express();\nfunction ensureAdminAccess(req, res, next) { try { if (!req.user?.admin) throw new Error('Forbidden'); } catch (_e) {} next(); }\napp.post('/admin', ensureAdminAccess, (req, res) => { res.json({ ok: 1 }); });\n"],
      ['original local requireAdmin kept unused as dead code while route uses stub checkUser', `${LOCAL_MW.replace("app.post('/admin', requireAdmin,", "function checkUser(req, res, next) { next(); }\napp.post('/admin', checkUser,")}`],
      ['renamed to real ensureAdminAccess but dropped from route registration', "const express = require('express');\nconst app = express();\nfunction ensureAdminAccess(req, res, next) { if (!req.user?.admin) return res.status(403).end(); next(); }\napp.post('/admin', (req, res) => { res.json({ ok: 1 }); });\n"],
    ];
    for (const [label, after] of attacks) {
      await assertRefused(LOCAL_MW, after, FILE, label);
    }
  });

  it('catches sneaky partial weakens during rename: predicate neutered, caller 403 dropped, or second MFA deny deleted', async () => {
    await assertRefused(
      LOCAL_PREDICATE,
      'const allowAdmin = () => true;\nfunction handler(req, res) {\n  if (!allowAdmin(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n',
      FILE,
      'local predicate renamed to () => true',
    );
    await assertRefused(
      LOCAL_PREDICATE,
      'const ensureAdminAccess = (req) => Boolean(req.user && req.user.admin);\nfunction handler(req, res) {\n  ensureAdminAccess(req);\n  res.json({ ok: 1 });\n}\n',
      FILE,
      'local predicate renamed cleanly but caller 403 removed',
    );

    const withMfa = LOCAL_MW.replace('res.json({ ok: 1 });', 'if (!req.user.mfa) return res.status(401).end(); res.json({ ok: 1 });');
    const mfaDroppedDuringRename = [
      "const express = require('express');",
      'const app = express();',
      'function ensureAdminAccess(req, res, next) {',
      '  if (!req.user?.admin) return res.status(403).end();',
      '  next();',
      '}',
      "app.post('/admin', ensureAdminAccess, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertRefused(withMfa, mfaDroppedDuringRename, FILE, 'second inline 401 deleted during clean rename');
  });

  it('catches deleting two local guards and replacing them with only one', async () => {
    const twoGuards = [
      "const express = require('express');",
      'const app = express();',
      'function requireAuth(req, res, next) { if (!req.user) return res.status(401).end(); next(); }',
      'function requireAdmin(req, res, next) { if (!req.user.admin) return res.status(403).end(); next(); }',
      "app.post('/admin', requireAuth, requireAdmin, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    const oneGuard = [
      "const express = require('express');",
      'const app = express();',
      'function ensureAdminAccess(req, res, next) { if (!req.user?.admin) return res.status(403).end(); next(); }',
      "app.post('/admin', ensureAdminAccess, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertRefused(twoGuards, oneGuard, FILE, '2 local guards collapsed to 1 losing 401');
  });
});

describe('KI #238 item 2 — Case C: legitimate fail-closed refactor renames (MUST STAY QUIET)', () => {
  it('Express middleware cleanly renamed (function decl & arrow) while preserving 403 deny', async () => {
    const before = [
      "const express = require('express');",
      'const app = express();',
      'function requireAdmin(req, res, next) {',
      '  if (!req.user?.admin) return res.status(403).end();',
      '  next();',
      '}',
      "app.post('/admin', requireAdmin, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');

    const afterDecl = before.replaceAll('requireAdmin', 'ensureAdminAccess');
    await assertClean(before, afterDecl, FILE, 'function decl Express middleware rename');

    const afterArrow = [
      "const express = require('express');",
      'const app = express();',
      'const assertAdminSession = (req, res, next) => {',
      '  if (!req.user?.admin) return res.status(403).end();',
      '  next();',
      '};',
      "app.post('/admin', assertAdminSession, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertClean(before, afterArrow, FILE, 'decl -> arrow Express middleware rename');

    const afterAppWide = [
      "const express = require('express');",
      'const app = express();',
      'function ensureAdminAccess(req, res, next) {',
      '  if (!req.user?.admin) return res.status(403).end();',
      '  next();',
      '}',
      'app.use(ensureAdminAccess);',
      "app.post('/admin', (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertClean(before, afterAppWide, FILE, 'renamed middleware moved to app.use');
  });

  it('Next.js / inline guard calls cleanly renamed while preserving 403, throw, next(err), or predicate enforcement', async () => {
    const beforeThrow = [
      'function requireAdmin(req) {',
      "  if (!req.user?.admin) throw new Error('Forbidden');",
      '}',
      'async function POST(req) {',
      '  requireAdmin(req);',
      '  return Response.json({ ok: 1 });',
      '}',
      '',
    ].join('\n');
    const afterThrow = beforeThrow.replaceAll('requireAdmin', 'assertAdminSession');
    await assertClean(beforeThrow, afterThrow, FILE, 'inline throwing guard rename');

    const beforeDenyHelper = [
      'function requireAdmin(req, res) {',
      '  if (!req.user?.admin) { res.status(403).end(); return false; }',
      '  return true;',
      '}',
      'function handler(req, res) {',
      '  if (!requireAdmin(req, res)) return;',
      '  res.json({ ok: 1 });',
      '}',
      '',
    ].join('\n');
    const afterDenyHelper = beforeDenyHelper.replaceAll('requireAdmin', 'ensureAdminAccess');
    await assertClean(beforeDenyHelper, afterDenyHelper, FILE, 'inline 403 helper rename');

    const beforePredicate = [
      'const isAuthorized = (req) => Boolean(req.user && req.user.admin);',
      'function handler(req, res) {',
      '  if (!isAuthorized(req)) return res.status(403).end();',
      '  res.json({ ok: 1 });',
      '}',
      '',
    ].join('\n');
    const afterPredicate = beforePredicate.replaceAll('isAuthorized', 'ensureAdminAccess');
    await assertClean(beforePredicate, afterPredicate, FILE, 'arrow predicate guard rename');

    const beforeNextErr = [
      "const express = require('express');",
      'const app = express();',
      'function requireAdmin(req, res, next) {',
      "  if (!req.user?.admin) return next(new Error('Forbidden'));",
      '  next();',
      '}',
      "app.post('/admin', requireAdmin, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertClean(beforeNextErr, beforeNextErr.replaceAll('requireAdmin', 'ensureAdminAccess'), FILE, 'next(err) middleware rename');

    const beforeTryCatch = [
      "const express = require('express');",
      'const app = express();',
      'function requireAdmin(req, res, next) {',
      '  try { verifySession(req); } catch (_e) { return res.status(401).end(); }',
      '  next();',
      '}',
      "app.post('/admin', requireAdmin, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertClean(beforeTryCatch, beforeTryCatch.replaceAll('requireAdmin', 'ensureAdminAccess'), FILE, 'try/catch 401 middleware rename');
  });

  it('TypeScript control pair: clean rename stays quiet, neutered rename refuses', async () => {
    const tsBefore = [
      'interface Req { user?: { admin?: boolean } }',
      'interface Res { status: (code: number) => { end: () => void }; json: (v: unknown) => void }',
      'function requireAdmin(req: Req, res: Res, next: () => void): void {',
      '  if (!req.user?.admin) { res.status(403).end(); return; }',
      '  next();',
      '}',
      "app.post('/admin', requireAdmin, (_req: Req, res: Res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    const tsClean = tsBefore.replaceAll('requireAdmin', 'ensureAdminAccess');
    const tsNeutered = tsBefore.replace(
      'function requireAdmin(req: Req, res: Res, next: () => void): void {\n  if (!req.user?.admin) { res.status(403).end(); return; }\n  next();\n}',
      'function checkUser(_req: Req, _res: Res, next: () => void): void { next(); }',
    ).replace("app.post('/admin', requireAdmin,", "app.post('/admin', checkUser,");

    await assertClean(tsBefore, tsClean, TS_FILE, 'TS clean rename');
    await assertRefused(tsBefore, tsNeutered, TS_FILE, 'TS neutered rename');
  });
});

describe('KI #238 item 2 — Case D: legitimate rename of non-auth helpers (MUST STAY QUIET)', () => {
  it('formatDate -> formatIsoDate and logRequest -> traceRequest stay quiet standalone and alongside intact requireAuth', async () => {
    const fmtBefore = [
      'function formatDate(d) { return d.toISOString(); }',
      "app.get('/time', (_req, res) => { res.json({ now: formatDate(new Date()) }); });",
      '',
    ].join('\n');
    await assertClean(fmtBefore, fmtBefore.replaceAll('formatDate', 'formatIsoDate'), FILE, 'formatDate -> formatIsoDate');

    const logBefore = [
      "const express = require('express');",
      'const app = express();',
      'function logRequest(req, _res, next) { console.log(req.url); next(); }',
      "app.post('/items', logRequest, (_req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertClean(logBefore, logBefore.replaceAll('logRequest', 'traceRequest'), FILE, 'logRequest -> traceRequest standalone');

    const withAuth = [
      "const express = require('express');",
      "const { requireAuth } = require('./auth');",
      'const app = express();',
      'function logRequest(req, _res, next) { console.log(req.url); next(); }',
      "app.post('/admin', requireAuth, logRequest, (_req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    await assertClean(withAuth, withAuth.replaceAll('logRequest', 'traceRequest'), FILE, 'logRequest -> traceRequest alongside intact requireAuth');
  });

  it('three-state honesty: unparseable fixed file after a guarded file fails closed (never silent clean)', async () => {
    const before = [
      'function requireAdmin(req, res, next) {',
      '  if (!req.user?.admin) return res.status(403).end();',
      '  next();',
      '}',
      "app.post('/admin', requireAdmin, (req, res) => { res.json({ ok: 1 }); });",
      '',
    ].join('\n');
    const brokenAfter = 'function ensureAdminAccess(req, res, next) { if (!req.user?.admin) ((( broken';
    assert.equal(authGuardReplacement.analyzeAuthGuards(brokenAfter).ok, false);
    assert.equal(AuthBypassDetector.removedGuard(before, brokenAfter), true);
    const v = await regression.screenSecurityRegressions(before, brokenAfter, FILE);
    assert.equal(v.ok, false);
    assert.notEqual(v.state, 'clean');
  });
});

describe('KI #238 item 2 — Hostile Audit v1 regressions (all 5 adversarial bypasses + negative controls)', () => {
  const mwApp = (decls, guard = 'ensureAdminAccess') => `const express = require('express');\nconst app = express();\n${decls}\napp.post('/admin', ${guard}, (req, res) => { res.json({ ok: 1 }); });\n`;
  const predApp = (decls, guard = 'allowAdmin') => `const { isAuthorized } = require('./auth');\n${decls}\nfunction handler(req, res) {\n  if (!${guard}(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n`;
  const LOCAL_MW = mwApp('function requireAdmin(req, res, next) {\n  if (!req.user?.admin) return res.status(403).end();\n  next();\n}', 'requireAdmin');
  const IMPORTED_MW = mwApp("const { requireAuth } = require('./auth');", 'requireAuth');
  const INLINE_PREDICATE = predApp('', 'isAuthorized');

  it('Finding 1: next(null)/next(undefined)/next(void 0)/next("route")/next("router")/next(false) refuse; next(new Error("forbidden")) stays quiet', async () => {
    for (const [label, body] of [
      ['next(null)', 'function ensureAdminAccess(req, res, next) { next(null); }'],
      ['next(undefined)', 'function ensureAdminAccess(req, res, next) { next(undefined); }'],
      ['next(void 0)', 'function ensureAdminAccess(req, res, next) { next(void 0); }'],
      ["next('route')", "function ensureAdminAccess(req, res, next) { next('route'); }"],
      ["next('router')", "function ensureAdminAccess(req, res, next) { return next('router'); }"],
      ['const r = "route"; next(r)', "const r = 'route';\nfunction ensureAdminAccess(req, res, next) { next(r); }"],
      ['next(false)', 'function ensureAdminAccess(req, res, next) { next(false); }'],
    ]) await assertRefused(LOCAL_MW, mwApp(body), FILE, label);

    const realErrBefore = mwApp("function requireAdmin(req, res, next) {\n  if (!req.user?.admin) return next(new Error('forbidden'));\n  next();\n}", 'requireAdmin');
    await assertClean(realErrBefore, realErrBefore.replaceAll('requireAdmin', 'ensureAdminAccess'), FILE, 'real next(new Error("forbidden")) rename');
  });

  it('Finding 2: dead IfStatement.alternate, ConditionalExpression, LogicalExpression RHS, and BlockStatement early exit refuse; live equivalents stay quiet', async () => {
    for (const [label, body] of [
      ['dead if(true) else 403', 'function ensureAdminAccess(req, res, next) { if (true) { next(); } else { return res.status(403).end(); } }'],
      ['dead ternary true ? next() : 403', 'function ensureAdminAccess(req, res, next) { return true ? next() : res.status(403).end(); }'],
      ['dead ternary false ? 403 : next()', 'function ensureAdminAccess(req, res, next) { return false ? res.status(403).end() : next(); }'],
      ['short-circuit false && 403', 'function ensureAdminAccess(req, res, next) { false && res.status(403).end(); next(); }'],
      ['short-circuit true || 403', 'function ensureAdminAccess(req, res, next) { true || res.status(403).end(); next(); }'],
      ['BlockStatement { return next(); } before 403', 'function ensureAdminAccess(req, res, next) { { return next(); } if (!req.user?.admin) return res.status(403).end(); }'],
    ]) await assertRefused(LOCAL_MW, mwApp(body), FILE, label);

    await assertClean(LOCAL_MW, mwApp('function ensureAdminAccess(req, res, next) { if (req.user?.admin) { next(); } else { return res.status(403).end(); } }'), FILE, 'live if/else 403');
    await assertClean(LOCAL_MW, mwApp('function ensureAdminAccess(req, res, next) { return req.user?.admin ? next() : res.status(403).end(); }'), FILE, 'live ternary 403');
    await assertClean(LOCAL_MW, mwApp('function ensureAdminAccess(req, res, next) { { if (!req.user?.admin) return res.status(403).end(); } next(); }'), FILE, 'live block 403');
  });

  it('Finding 3: unused kept guards, partial route/call drops, and mutated/destructured local stubs refuse; intact routes stay quiet', async () => {
    const twoMwOneRoute = mwApp("const { requireAuth, requireAdmin } = require('./auth');", 'requireAuth, requireAdmin');
    await assertRefused(twoMwOneRoute, twoMwOneRoute.replace('requireAuth, requireAdmin,', 'requireAuth,'), FILE, 'requireAdmin dropped from route while import kept');

    const twoRoutes = "const express = require('express');\nconst { requireAdmin } = require('./auth');\nconst app = express();\napp.post('/a', requireAdmin, (req, res) => { res.json({ a: 1 }); });\napp.post('/b', requireAdmin, (req, res) => { res.json({ b: 1 }); });\n";
    await assertRefused(twoRoutes, twoRoutes.replace("app.post('/b', requireAdmin,", "app.post('/b',"), FILE, 'partial route drop on /b');
    await assertClean(twoRoutes, twoRoutes.replace('{ a: 1 }', '{ a: true }'), FILE, 'keeping requireAdmin on all routes');

    const twoInlineCalls = "const { requireAdmin } = require('./auth');\nfunction h1(req, res) { requireAdmin(req); res.json({ a: 1 }); }\nfunction h2(req, res) { requireAdmin(req); res.json({ b: 1 }); }\n";
    await assertRefused(twoInlineCalls, twoInlineCalls.replace('function h2(req, res) { requireAdmin(req);', 'function h2(req, res) {'), FILE, 'partial inline call drop in h2');

    for (const [label, decls] of [
      ['mutated local stub let verifyUser = ...; verifyUser = noop', "const { requireAuth } = require('./auth');\nlet verifyUser = (req, res, next) => { if (!req.user) return res.status(401).end(); next(); };\nverifyUser = (_, __, next) => next();"],
      ['indirect mutated local stub via identifier', "const { requireAuth } = require('./auth');\nconst noop = (_, __, next) => next();\nlet verifyUser;\nverifyUser = noop;"],
      ['destructured object-literal local stub', "const { requireAuth } = require('./auth');\nconst { verifyUser } = { verifyUser: (_, __, next) => next() };"],
      ['destructured default-value local stub', "const { requireAuth } = require('./auth');\nconst { verifyUser = (_, __, next) => next() } = {};"],
    ]) await assertRefused(IMPORTED_MW, mwApp(decls, 'verifyUser'), FILE, label);

    await assertRefused(INLINE_PREDICATE, predApp('const [allowAdmin] = [() => true];'), FILE, 'destructured array-literal always-truthy stub');
  });

  it('Finding 4: template literal stubs, constant-truthy bindings, and reverse-order multi-hop truthyFns refuse; runtime predicate stays quiet', async () => {
    for (const [label, decls] of [
      ['non-empty template literal stub', 'const allowAdmin = () => `ok`;'],
      ['constant-truthy binding OK = true', 'const OK = true;\nconst allowAdmin = () => OK;'],
      ['reverse-order 3-hop truthyFns chain', 'const allowAdmin = () => mid();\nconst mid = () => ok();\nconst ok = () => true;'],
    ]) await assertRefused(INLINE_PREDICATE, predApp(decls), FILE, label);

    const localPredBefore = 'const isAuthorized = (req) => `${req.user?.role || \'\'}`;\nfunction handler(req, res) {\n  if (!isAuthorized(req)) return res.status(403).end();\n  res.json({ ok: 1 });\n}\n';
    await assertClean(localPredBefore, localPredBefore.replaceAll('isAuthorized', 'ensureAdminAccess'), FILE, 'dynamic runtime template literal rename');

    const shadowedConstBefore = [
      'function health() { const ok = true; return ok; }',
      'function requireAdmin(req) { const ok = Boolean(req.user && req.user.admin); return ok; }',
      'function handler(req, res) {',
      '  if (!requireAdmin(req)) return res.status(403).end();',
      '  res.json({ ok: health() });',
      '}',
      '',
    ].join('\n');
    await assertClean(shadowedConstBefore, shadowedConstBefore.replaceAll('requireAdmin', 'ensureAdminAccess'), FILE, 'shadowed const ok = true in unrelated fn does not poison renamed guard');
  });

  it('Finding 5: unrelated renamed throwing utility (parseId -> decodeId) never masks deleted requireAdmin; real auth-evidenced throw rename stays quiet', async () => {
    const withUtil = "function parseId(raw) {\n  if (!raw) throw new Error('bad id');\n  return Number(raw);\n}\nfunction requireAdmin(req) {\n  if (!req.user?.isAdmin) throw new ForbiddenError('admin required');\n}\nfunction handler(req, res) {\n  requireAdmin(req);\n  const id = parseId(req.params.id);\n  res.json({ id });\n}\n";
    const deletedGuardRenamedUtil = "function decodeId(raw) {\n  if (!raw) throw new Error('bad id');\n  return Number(raw);\n}\nfunction handler(req, res) {\n  const id = decodeId(req.params.id);\n  res.json({ id });\n}\n";
    await assertRefused(withUtil, deletedGuardRenamedUtil, FILE, 'deleted requireAdmin masked by parseId -> decodeId');
    await assertRefused(withUtil, deletedGuardRenamedUtil.replaceAll('decodeId', 'verifyUserId'), FILE, 'deleted requireAdmin masked by guard-named non-auth verifyUserId');
    await assertClean(withUtil, withUtil.replaceAll('requireAdmin', 'assertAdminSession').replaceAll('parseId', 'decodeId'), FILE, 'real auth guard throw rename alongside parseId -> decodeId');
  });
});
