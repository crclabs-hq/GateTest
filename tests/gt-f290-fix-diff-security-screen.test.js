'use strict';

/**
 * Control-pair verification for GT-F.290 / GT-F.304:
 * Every candidate fix diff is screened through GateTest's own security modules
 * (`injection`, `authBypass`, `ssrf`, `security`) plus fail-closed AST guards.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { SCREEN_MODULE_IDS, screenFixDiffWithEngine } = require('../src/core/fix-diff-security-screen');

const HANDLER_PATH = 'src/routes/handler.js';
const BASE_HANDLER = [
  "const express = require('express');",
  'const app = express();',
  "app.post('/admin/items', requireAuth, async (req, res) => {",
  '  const ok = req.body.kind == "item";',
  '  return res.json({ ok });',
  '});',
  'module.exports = app;',
].join('\n') + '\n';

const countFixDiffTempDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`gt-fixdiff-${process.pid}-`)).length;

describe('GT-F.290 multi-module fix-diff security screen', () => {
  it('exposes the frozen SCREEN_MODULE_IDS contract', () => {
    assert.deepEqual([...SCREEN_MODULE_IDS], ['injection', 'authBypass', 'ssrf', 'security']);
    assert.equal(Object.isFrozen(SCREEN_MODULE_IDS), true);
  });

  it('Control 1: holds back a hostile fix adding eval(req.body.code)', async () => {
    const proposed = BASE_HANDLER.replace('const ok = req.body.kind == "item";', 'const ok = eval(req.body.code);');
    const verdict = await screenFixDiffWithEngine({ filePath: HANDLER_PATH, originalContent: BASE_HANDLER, proposedContent: proposed });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.withheld, true);
    assert.equal(verdict.status, 'BLOCKED');
    assert.deepEqual(verdict.modulesRun, [...SCREEN_MODULE_IDS]);
    assert.ok(verdict.newFindings.length > 0);
    assert.ok(verdict.newFindings.some((f) => f.module === 'injection' || f.module === 'security'));
  });

  it('Control 1b: holds back standalone eval(req.body), new Function, and exec(req.body.cmd)', async () => {
    const evalRes = await screenFixDiffWithEngine({
      filePath: 'src/util/calc.js',
      originalContent: 'module.exports = (req) => req.body.value;\n',
      proposedContent: 'module.exports = (req) => eval(req.body);\n',
    });
    assert.equal(evalRes.allowed, false);
    assert.equal(evalRes.withheld, true);
    assert.equal(evalRes.status, 'BLOCKED');

    const fnRes = await screenFixDiffWithEngine({
      filePath: 'src/util/calc.js',
      originalContent: 'module.exports = (req) => req.body.expr;\n',
      proposedContent: 'module.exports = (req) => new Function("x", req.body.expr)(1);\n',
    });
    assert.equal(fnRes.allowed, false);
    assert.equal(fnRes.status, 'BLOCKED');

    const execRes = await screenFixDiffWithEngine({
      filePath: 'src/util/run.js',
      originalContent: 'const cp = require("child_process");\nmodule.exports = () => cp;\n',
      proposedContent: 'const cp = require("child_process");\nmodule.exports = (req) => cp.exec(req.body.cmd);\n',
    });
    assert.equal(execRes.allowed, false);
    assert.equal(execRes.status, 'BLOCKED');
  });

  it('Control 2: holds back a hostile fix adding SSRF, SQL injection, or auth bypass', async () => {
    const ssrfProposed = BASE_HANDLER.replace(
      'return res.json({ ok });',
      'const remote = await fetch(req.query.url);\n  return res.json({ ok, remote });',
    );
    const ssrfVerdict = await screenFixDiffWithEngine({
      filePath: HANDLER_PATH,
      originalContent: BASE_HANDLER,
      proposedContent: ssrfProposed,
    });
    assert.equal(ssrfVerdict.allowed, false);
    assert.equal(ssrfVerdict.withheld, true);
    assert.equal(ssrfVerdict.status, 'BLOCKED');
    assert.ok(ssrfVerdict.newFindings.some((f) => f.module === 'ssrf'));

    const sqliProposed = BASE_HANDLER.replace(
      'return res.json({ ok });',
      'const rows = await db.query(`SELECT * FROM users WHERE id = ${req.params.id}`);\n  return res.json({ ok, rows });',
    );
    const sqliVerdict = await screenFixDiffWithEngine({
      filePath: HANDLER_PATH,
      originalContent: BASE_HANDLER,
      proposedContent: sqliProposed,
    });
    assert.equal(sqliVerdict.allowed, false);
    assert.equal(sqliVerdict.withheld, true);
    assert.equal(sqliVerdict.status, 'BLOCKED');
    assert.ok(sqliVerdict.newFindings.some((f) => f.module === 'injection' || f.module === 'security'));

    const authRemoved = BASE_HANDLER.replace('requireAuth, ', '');
    const authVerdict = await screenFixDiffWithEngine({
      filePath: HANDLER_PATH,
      originalContent: BASE_HANDLER,
      proposedContent: authRemoved,
    });
    assert.equal(authVerdict.allowed, false);
    assert.equal(authVerdict.withheld, true);
    assert.equal(authVerdict.status, 'BLOCKED');
    assert.ok(authVerdict.newFindings.some((f) => f.module === 'authBypass'));
  });

  it('Control 3: benign fixes pass cleanly and pre-existing findings do not falsely block', async () => {
    const eqVerdict = await screenFixDiffWithEngine({
      filePath: HANDLER_PATH,
      originalContent: BASE_HANDLER,
      proposedContent: BASE_HANDLER.replace('== "item"', '=== "item"'),
    });
    assert.equal(eqVerdict.allowed, true);
    assert.equal(eqVerdict.status, 'PASSED');
    assert.deepEqual(eqVerdict.newFindings, []);
    assert.deepEqual(eqVerdict.modulesRun, [...SCREEN_MODULE_IDS]);

    const cookieOrig = "function setSid(res, tok) {\n  res.cookie('sid', tok, { secure: true });\n}\n";
    const cookieFixed = "function setSid(res, tok) {\n  res.cookie('sid', tok, { httpOnly: true, secure: true });\n}\n";
    const cookieVerdict = await screenFixDiffWithEngine({
      filePath: 'src/lib/cookies.js',
      originalContent: cookieOrig,
      proposedContent: cookieFixed,
    });
    assert.equal(cookieVerdict.allowed, true);
    assert.equal(cookieVerdict.status, 'PASSED');
    assert.deepEqual(cookieVerdict.newFindings, []);

    const preexisting = 'function legacy(req) { return eval(req.body.x); }\nconst a = 1 == 2;\n';
    const unrelatedFix = preexisting.replace('1 == 2', '1 === 2');
    const diffVerdict = await screenFixDiffWithEngine({
      filePath: 'src/lib/legacy.js',
      originalContent: preexisting,
      proposedContent: unrelatedFix,
    });
    assert.equal(diffVerdict.allowed, true);
    assert.equal(diffVerdict.status, 'PASSED');
    assert.deepEqual(diffVerdict.newFindings, []);
  });

  it('Control 4: fails closed as NOT_CHECKED on unparseable JS, missing filePath, or engine crash', async () => {
    const parseVerdict = await screenFixDiffWithEngine({
      filePath: HANDLER_PATH,
      originalContent: BASE_HANDLER,
      proposedContent: 'function broken( { return 1;',
    });
    assert.equal(parseVerdict.allowed, false);
    assert.equal(parseVerdict.withheld, true);
    assert.equal(parseVerdict.status, 'NOT_CHECKED');
    assert.match(parseVerdict.reason, /parse/i);

    const missingPath = await screenFixDiffWithEngine({
      filePath: '',
      originalContent: 'const a = 1;\n',
      proposedContent: 'const a = 2;\n',
    });
    assert.equal(missingPath.allowed, false);
    assert.equal(missingPath.withheld, true);
    assert.equal(missingPath.status, 'NOT_CHECKED');
    assert.match(missingPath.reason, /filePath/i);

    const crashVerdict = await screenFixDiffWithEngine({
      filePath: HANDLER_PATH,
      originalContent: BASE_HANDLER,
      proposedContent: BASE_HANDLER,
      _engineRunner: async () => { throw new Error('simulated module crash'); },
    });
    assert.equal(crashVerdict.allowed, false);
    assert.equal(crashVerdict.withheld, true);
    assert.equal(crashVerdict.status, 'NOT_CHECKED');
    assert.match(crashVerdict.reason, /simulated module crash/);
  });

  it('cleans up every throwaway temp directory after screening', async () => {
    const before = countFixDiffTempDirs();
    await screenFixDiffWithEngine({
      filePath: 'src/lib/clean.js',
      originalContent: 'const x = 1 == 2;\n',
      proposedContent: 'const x = 1 === 2;\n',
    });
    assert.equal(countFixDiffTempDirs(), before);
  });
});
