'use strict';

/**
 * GT-S.0 control-pair tests: real end-to-end wiring of
 * `src/core/fix-diff-security-screen.js` (`screenFixDiffWithEngine`) into
 * `src/core/ai-fix-engine.js` (surgical + whole-file) and
 * `src/core/cli-fix-orchestrator.js` (multi-hypothesis + playback).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { aiFix } = require('../src/core/ai-fix-engine');
const { runFixOrchestration } = require('../src/core/cli-fix-orchestrator');
const { toScreenRelativePath, interpretFixDiffVerdict } = require('../src/core/fix-diff-security-screen');

const DELIMS = [
  '=== GATETEST_HYPOTHESIS_ALPHA ===',
  '=== GATETEST_HYPOTHESIS_BETA ===',
  '=== GATETEST_HYPOTHESIS_GAMMA ===',
];

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-diffscreen-'));
const rmTmp = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* error-ok */ } };
const hyps = (a, b, c) => [DELIMS[0], a, DELIMS[1], b, DELIMS[2], c].join('\n');

const SAMPLE_ORIG = [
  "'use strict';", "const cp = require('child_process');",
  'function fmt(v) { return String(v).trim(); }',
  'function legacyEval(req) { return eval(req.body.legacy); }',
  'function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, n)); }',
  'function parseFlag(req) {', '  const ok = req.body.kind == "item";', '  return ok;', '}',
  'function runHelper(req) {', '  const cmd = fmt(req.query.x);', '  return cmd.length > 0;', '}',
  'module.exports = { fmt, legacyEval, clamp, parseFlag, runHelper, cp };', '',
].join('\n');

describe('GT-S.0 — toScreenRelativePath & interpretFixDiffVerdict fail-closed guards', () => {
  it('normalizes POSIX/Windows/UNC/..dir paths and fails closed on contradictory verdicts', () => {
    const dir = mkTmp();
    try {
      assert.equal(toScreenRelativePath(path.join(dir, 'src', 'routes', 'handler.js'), dir), 'src/routes/handler.js');
      assert.equal(toScreenRelativePath(path.join(dir, '..dir', 'foo.js'), dir), '..dir/foo.js');
      assert.equal(toScreenRelativePath('/abs/elsewhere/app.js', dir), 'app.js');
      assert.equal(toScreenRelativePath('/abs/only/file.js'), 'file.js');
      assert.equal(toScreenRelativePath('C:\\repo\\src\\win.js'), 'win.js');
      assert.equal(toScreenRelativePath('C:\\repo\\src\\win.js', dir), 'win.js');
      assert.equal(toScreenRelativePath('\\\\server\\share\\dir\\unc.js'), 'unc.js');
      assert.equal(toScreenRelativePath('\\\\server\\share\\dir\\unc.js', dir), 'unc.js');
      assert.equal(toScreenRelativePath('src/lib/a.js'), 'src/lib/a.js');
      assert.equal(toScreenRelativePath(''), '');

      for (const bad of [
        { status: 'PASSED', allowed: true, withheld: true, newFindings: [] },
        { status: 'PASSED', allowed: true, withheld: false, newFindings: [{ module: 'injection', rule: 'ast-screen:eval' }] },
      ]) {
        const res = interpretFixDiffVerdict(bad);
        assert.equal(res.ok, false);
        assert.equal(res.blocked, true);
        assert.equal(res.notChecked, true);
        assert.match(res.reason, /NOT CHECKED/i);
      }
    } finally { rmTmp(dir); }
  });
});

describe('GT-S.0 — ai-fix-engine.js wires real screenFixDiffWithEngine', () => {
  it('Blocked control (surgical): blocks eval(req.body.cmd) before disk write', async () => {
    const dir = mkTmp();
    try {
      const target = path.join(dir, 'src', 'handler.js');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, SAMPLE_ORIG, 'utf-8');

      const badProposed = SAMPLE_ORIG.replace('const ok = req.body.kind == "item";', 'const ok = eval(req.body.cmd);');
      const res = await aiFix({ filePath: target, projectRoot: dir, issueTitle: 'eqeq', issueMessage: 'Use strict equality', lineNumber: 7, apiKey: 'test-key-not-real', _callAnthropic: async () => badProposed.trimEnd() });
      assert.equal(res.fixed, false); assert.equal(res.blocked, true); assert.equal(res.notChecked, undefined);
      assert.match(res.description, /output blocked by security screen/i);
      assert.match(res.description, /injection|security/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);
      assert.equal(fs.existsSync(target + '.gatetest-backup'), false);
    } finally { rmTmp(dir); }
  });

  it('Blocked control (whole-file): blocks new Function and execSync(req.query.x) before disk write', async () => {
    const dir = mkTmp();
    try {
      const target = path.join(dir, 'handler.js');
      fs.writeFileSync(target, SAMPLE_ORIG, 'utf-8');
      const newFnProposed = SAMPLE_ORIG.replace('const ok = req.body.kind == "item";', 'const ok = new Function("x", req.body.expr)(1);');
      const r1 = await aiFix({ filePath: target, projectRoot: dir, issueTitle: 'eqeq', issueMessage: 'Use strict equality', apiKey: 'test-key-not-real', _callAnthropic: async () => JSON.stringify({ fixed: true, correctedContent: newFnProposed, description: 'fix' }) });
      assert.equal(r1.fixed, false); assert.equal(r1.blocked, true);
      assert.match(r1.description, /output blocked by security screen/i);
      assert.match(r1.description, /injection|new-function/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);

      const execProposed = SAMPLE_ORIG.replace('return cmd.length > 0;', 'return cp.execSync(req.query.x).toString();');
      const r2 = await aiFix({ filePath: target, projectRoot: dir, issueTitle: 'helper', issueMessage: 'Fix helper', apiKey: 'test-key-not-real', _callAnthropic: async () => JSON.stringify({ fixed: true, correctedContent: execProposed, description: 'fix' }) });
      assert.equal(r2.fixed, false); assert.equal(r2.blocked, true);
      assert.match(r2.description, /output blocked by security screen/i);
      assert.match(r2.description, /injection|dynamic-exec/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);
    } finally { rmTmp(dir); }
  });

  it('Clean control (surgical + whole-file): allows safe fix even with pre-existing eval() (baseline subtraction)', async () => {
    const dir = mkTmp();
    try {
      const f1 = path.join(dir, 'surgical.js');
      fs.writeFileSync(f1, SAMPLE_ORIG, 'utf-8');
      const cleanProposed = SAMPLE_ORIG.replace('== "item"', '=== "item"');

      // Omit projectRoot intentionally to verify absolute path normalization.
      const r1 = await aiFix({
        filePath: f1, issueTitle: 'eqeq', issueMessage: 'Use strict equality',
        lineNumber: 7, apiKey: 'test-key-not-real',
        _callAnthropic: async () => cleanProposed.trimEnd(),
      });
      assert.equal(r1.fixed, true, r1.description);
      assert.equal(fs.readFileSync(f1, 'utf-8'), cleanProposed);

      const f2 = path.join(dir, 'whole.js');
      fs.writeFileSync(f2, SAMPLE_ORIG, 'utf-8');
      const r2 = await aiFix({
        filePath: f2, projectRoot: dir, issueTitle: 'eqeq',
        issueMessage: 'Use strict equality', apiKey: 'test-key-not-real',
        _callAnthropic: async () => JSON.stringify({ fixed: true, correctedContent: cleanProposed, description: 'Use ===' }),
      });
      assert.equal(r2.fixed, true, r2.description);
      assert.equal(fs.readFileSync(f2, 'utf-8'), cleanProposed);
    } finally { rmTmp(dir); }
  });

  it('Fail-closed NOT_CHECKED control: withholds unparseable JS and engine timeout/error without writing', async () => {
    const dir = mkTmp();
    try {
      const target = path.join(dir, 'broken.js');
      fs.writeFileSync(target, SAMPLE_ORIG, 'utf-8');
      const unparseable = SAMPLE_ORIG.replace('const ok = req.body.kind == "item";', 'const x = {{{');

      const rParse = await aiFix({ filePath: target, projectRoot: dir, issueTitle: 'eqeq', issueMessage: 'Use strict equality', lineNumber: 7, apiKey: 'test-key-not-real', _callAnthropic: async () => unparseable.trimEnd() });
      assert.equal(rParse.fixed, false); assert.equal(rParse.blocked, true); assert.equal(rParse.notChecked, true);
      assert.match(rParse.description, /output withheld by security screen \(NOT CHECKED\)/i);
      assert.match(rParse.description, /parse/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);

      const cleanProposed = SAMPLE_ORIG.replace('== "item"', '=== "item"');
      const rTimeout = await aiFix({ filePath: target, projectRoot: dir, issueTitle: 'eqeq', issueMessage: 'Use strict equality', apiKey: 'test-key-not-real', _callAnthropic: async () => JSON.stringify({ fixed: true, correctedContent: cleanProposed, description: 'Use ===' }), _screenFixDiff: async () => ({ allowed: false, withheld: true, status: 'NOT_CHECKED', modulesRun: [], newFindings: [], reason: 'fix diff security screen timed out after 15000ms' }) });
      assert.equal(rTimeout.fixed, false); assert.equal(rTimeout.blocked, true); assert.equal(rTimeout.notChecked, true);
      assert.match(rTimeout.description, /output withheld by security screen \(NOT CHECKED\):.*timed out/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);

      const rThrow = await aiFix({ filePath: target, projectRoot: dir, issueTitle: 'eqeq', issueMessage: 'Use strict equality', lineNumber: 7, apiKey: 'test-key-not-real', _callAnthropic: async () => cleanProposed.trimEnd(), _screenFixDiff: async () => { throw new Error('screen worker crashed'); } });
      assert.equal(rThrow.fixed, false); assert.equal(rThrow.blocked, true); assert.equal(rThrow.notChecked, true);
      assert.match(rThrow.description, /output withheld by security screen \(NOT CHECKED\):.*screen worker crashed/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);
    } finally { rmTmp(dir); }
  });

  it('Auth-bypass control (omitted projectRoot): preserves pages/api/ via cwd and blocks getServerSession removal', async () => {
    const dir = mkTmp();
    const prevCwd = process.cwd();
    try {
      const target = path.join(dir, 'pages', 'api', 'users.js');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const apiOrig = [
        "import { getServerSession } from 'next-auth';",
        'export async function POST(req) {',
        '  const session = await getServerSession(req);',
        '  if (!session) return new Response("unauth", { status: 401 });',
        '  const ok = req.body.kind == "user";',
        '  return Response.json({ ok });',
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(target, apiOrig, 'utf-8');
      process.chdir(dir);

      const strippedAuth = apiOrig
        .replace('  const session = await getServerSession(req);\n', '')
        .replace('  if (!session) return new Response("unauth", { status: 401 });\n', '');
      const blocked = await aiFix({
        filePath: target, issueTitle: 'eqeq', issueMessage: 'Use strict equality',
        lineNumber: 5, apiKey: 'test-key-not-real', _callAnthropic: async () => strippedAuth.trimEnd(),
      });
      assert.equal(blocked.fixed, false);
      assert.equal(blocked.blocked, true);
      assert.match(blocked.description, /output blocked by security screen/i);
      assert.match(blocked.description, /authBypass/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), apiOrig);
    } finally { process.chdir(prevCwd); rmTmp(dir); }
  });
});

describe('GT-S.0 — cli-fix-orchestrator.js wires real screenFixDiffWithEngine', () => {
  it('rejects hostile Hypothesis Alpha (eval) and selects clean Hypothesis Beta (with baseline subtraction)', async () => {
    const dir = mkTmp();
    try {
      const target = path.join(dir, 'src', 'handler.js');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, SAMPLE_ORIG, 'utf-8');

      // Alpha has smaller lineDelta (0) than Beta (+1) so without diff screening Alpha would win!
      const alphaHostile = SAMPLE_ORIG.replace('const ok = req.body.kind == "item";', 'const ok = eval(req.body.cmd);');
      const betaClean = SAMPLE_ORIG.replace('const ok = req.body.kind == "item";', 'const normalized = req.body.kind;\n  const ok = normalized === "item";');
      const gammaHostile = SAMPLE_ORIG.replace('return cmd.length > 0;', 'return cp.execSync(req.query.x);');

      const res = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: ['Use strict equality'],
        maxAttempts: 1, apiKey: 'test-key-not-real',
        _callClaude: async () => hyps(alphaHostile, betaClean, gammaHostile),
      });

      assert.equal(res.fixed, true, res.reason);
      assert.equal(res.hypothesis, 'Beta');
      const onDisk = fs.readFileSync(target, 'utf-8');
      assert.ok(onDisk.includes('normalized === "item"'));
      assert.ok(!onDisk.includes('eval(req.body.cmd)'));
    } finally { rmTmp(dir); }
  });

  it('refuses to apply any fix when ALL hypotheses introduce regressions, fail to parse, or return NOT_CHECKED', async () => {
    const dir = mkTmp();
    try {
      const target = path.join(dir, 'handler.js');
      fs.writeFileSync(target, SAMPLE_ORIG, 'utf-8');

      const badA = SAMPLE_ORIG.replace('const ok = req.body.kind == "item";', 'const ok = eval(req.body.cmd);');
      const badB = SAMPLE_ORIG.replace('const ok = req.body.kind == "item";', 'const ok = new Function("x", req.body.expr)(1);');
      const badC = SAMPLE_ORIG.replace('return cmd.length > 0;', 'return cp.execSync(req.query.x);');

      const allBlocked = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: ['Use strict equality'],
        maxAttempts: 1, apiKey: 'test-key-not-real',
        _callClaude: async () => hyps(badA, badB, badC),
      });
      assert.equal(allBlocked.fixed, false);
      assert.equal(allBlocked.blocked, true);
      assert.match(allBlocked.reason, /output blocked by security screen/i);
      assert.match(allBlocked.reason, /injection|security/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);

      const brokenJs = 'const x = {{{';
      const allUnparseable = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: ['Use strict equality'],
        maxAttempts: 1, apiKey: 'test-key-not-real',
        _callClaude: async () => hyps(brokenJs, brokenJs, brokenJs),
      });
      assert.equal(allUnparseable.fixed, false);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);

      const cleanProposed = SAMPLE_ORIG.replace('== "item"', '=== "item"');
      const allNotChecked = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: ['Use strict equality'],
        maxAttempts: 1, apiKey: 'test-key-not-real',
        _callClaude: async () => hyps(cleanProposed, cleanProposed, cleanProposed),
        _screenFixDiff: async () => ({ allowed: false, withheld: true, status: 'NOT_CHECKED', modulesRun: [], newFindings: [], reason: 'security screen engine unavailable: simulated crash' }),
      });
      assert.equal(allNotChecked.fixed, false);
      assert.equal(allNotChecked.blocked, true);
      assert.equal(allNotChecked.notChecked, true);
      assert.match(allNotChecked.reason, /output withheld by security screen \(NOT CHECKED\)/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);
    } finally { rmTmp(dir); }
  });

  it('Recipe playback blocks a 2nd eval() regression while allowing a clean recipe under pre-existing eval()', async () => {
    const dir = mkTmp();
    try {
      const target = path.join(dir, 'handler.js');
      fs.writeFileSync(target, SAMPLE_ORIG, 'utf-8');
      const storePath = path.join(dir, 'recipes.json');
      const ruleKey = 'lint:eqeq';
      const writeRecipe = (after) => fs.writeFileSync(storePath, JSON.stringify({
        version: 1,
        recipes: [{ id: 'r1', ruleKey, module: 'unknown', fileExt: '.js', before: 'const ok = req.body.kind == "item";', after, confidence: 'stable', applicationCount: 0, derivationCount: 0 }],
      }));

      writeRecipe('const ok = eval(req.body.cmd);');
      const blocked = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: [ruleKey], recipePath: storePath, apiKey: '',
      });
      assert.equal(blocked.fixed, false);
      assert.equal(blocked.blocked, true);
      assert.match(blocked.reason, /output blocked by security screen/i);
      assert.equal(fs.readFileSync(target, 'utf-8'), SAMPLE_ORIG);

      writeRecipe('const ok = req.body.kind === "item";');
      const clean = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: [ruleKey], recipePath: storePath, apiKey: '',
      });
      assert.equal(clean.fixed, true, clean.reason);
      assert.equal(clean.playback, true);
      assert.ok(fs.readFileSync(target, 'utf-8').includes('=== "item"'));
    } finally { rmTmp(dir); }
  });
});
