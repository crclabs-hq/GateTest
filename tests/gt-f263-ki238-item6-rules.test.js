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
