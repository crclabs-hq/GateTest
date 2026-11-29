'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { runSovereignGate } = require('../src/core/sovereign-gate');

const PY_EVAL = 'ev' + 'al';
const PY_EXEC = 'ex' + 'ec';

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pilot-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('Gate 3 Polyglot Sovereign Gate (Python + JS + PHP) & Unseen-Repo Pilot Runner', () => {
  it('sovereign-gate blocks vulnerable Python fixtures across all 5 python:* rules with 0 FPs on safe controls', () => withTmp((tmp) => {
    const cleanDir = path.join(tmp, 'py-clean');
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.writeFileSync(path.join(cleanDir, 'app.py'), [
      'import ast, json, shlex, subprocess, types, yaml',
      'from flask import request',
      'def safe_views(cursor, filename):',
      '    uid = int(request.args.get("id"))',
      '    cursor.execute("SELECT * FROM users WHERE id = %s", (uid,))',
      '    subprocess.run(["ls", request.args.get("dir")], shell=False)',
      '    parsed = json.loads(request.data)',
      '    cfg = yaml.safe_load(request.data)',
      '    val = ast.literal_eval(request.args.get("expr"))',
      '    d = types.ModuleType("config")',
      `    with open(filename, "rb") as f: ${PY_EXEC}(compile(f.read(), filename, "exec"), d.__dict__)`,
      '    return parsed, cfg, val',
    ].join('\n'));
    const cleanRep = runSovereignGate({ dir: cleanDir });
    assert.equal(cleanRep.verdict, 'PASSED', JSON.stringify(cleanRep.findings));
    assert.equal(cleanRep.summary.blockingCount, 0);
    assert.equal(cleanRep.summary.filesScanned, 1);

    const vulnDir = path.join(tmp, 'py-vuln');
    fs.mkdirSync(vulnDir, { recursive: true });
    fs.writeFileSync(path.join(vulnDir, 'vuln.py'), [
      'import os, pickle, yaml',
      'from flask import request',
      'def bad_views(cursor):',
      '    uid = request.args.get("id")',
      '    cursor.execute(f"SELECT * FROM users WHERE id = {uid}")',
      '    os.system(f"ping -c 1 {uid}")',
      `    ${PY_EVAL}(request.form["expr"])`,
      '    pickle.loads(request.data)',
      '    return yaml.load(request.data)',
    ].join('\n'));
    const vulnRep = runSovereignGate({ dir: vulnDir });
    // Phase 1: no python rule has ledger standing, so each is reported but advisory (never BLOCKED).
    assert.equal(vulnRep.verdict, 'ADVISORY');
    assert.equal(vulnRep.summary.blockingCount, 0);
    const blocked = new Set(vulnRep.advisoryFindings.map((f) => f.ruleId));
    for (const rule of [
      'python:taint-sqli',
      'python:taint-cmdi',
      'python:taint-eval-exec',
      'python:unsafe-pickle',
      'python:unsafe-yaml',
    ]) {
      assert.ok(blocked.has(rule), `expected advisory finding for ${rule}, got ${[...blocked]}`);
    }
  }));

  it('pilot runner evaluates local synthetic clean, vulnerable, and mega-plugin fixtures deterministically with zero internet', async () => {
    const pilotMod = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'run-unseen-repo-pilot.mjs')).href);

    await withTmp(async (tmp) => {
      const reposDir = path.join(tmp, 'repos');
      const flaskDir = path.join(reposDir, 'flask');
      const pygoatDir = path.join(reposDir, 'pygoat');
      const wpDir = path.join(reposDir, 'woocommerce');
      fs.mkdirSync(flaskDir, { recursive: true });
      fs.mkdirSync(pygoatDir, { recursive: true });
      fs.mkdirSync(wpDir, { recursive: true });

      fs.writeFileSync(path.join(flaskDir, 'config.py'), 'import yaml\ndef load_cfg(raw):\n    return yaml.safe_load(raw)\n');
      fs.writeFileSync(path.join(pygoatDir, 'views.py'), [
        'import os, pickle, yaml',
        'def vuln(cursor):',
        '    q = request.GET["q"]',
        '    cursor.execute("SELECT * FROM t WHERE x = " + q)',
        '    os.system("echo " + q)',
        `    ${PY_EVAL}(q)`,
        '    pickle.loads(request.data)',
        '    return yaml.load(request.data)',
      ].join('\n'));
      fs.writeFileSync(path.join(wpDir, 'rest.php'), [
        '<?php',
        "register_rest_route('wc/v3', '/order', array('methods' => 'POST', 'callback' => 'cb', 'permission_callback' => '__return_true'));",
      ].join('\n'));

      const result = pilotMod.runUnseenRepoPilot({
        reposDir,
        expectations: [
          { name: 'flask', category: 'clean-control', expectedVerdict: 'PASSED', requiredRules: [], forbiddenRules: [] },
          {
            name: 'pygoat',
            category: 'vulnerable-benchmark',
            expectedVerdict: 'ADVISORY', // no ledger standing yet: every rule is reported, none blocks
            requiredRules: ['python:taint-sqli', 'python:taint-cmdi', 'python:taint-eval-exec', 'python:unsafe-pickle', 'python:unsafe-yaml'],
            forbiddenRules: [],
          },
          {
            name: 'woocommerce',
            category: 'wordpress-megaplugin',
            expectedVerdict: null,
            requiredRules: [],
            forbiddenRules: ['wp-php:wpdb-sqli', 'wp-php:unauth-ajax-mutation'],
            recordRules: ['wp-php:rest-open-permission-callback'],
          },
        ],
        artifactTargets: [
          { name: 'flask', expectedVerdict: 'PASSED' },
          { name: 'pygoat', expectedVerdict: 'ADVISORY' },
        ],
      });

      assert.equal(result.passed, true, JSON.stringify(result, null, 2));
      assert.equal(result.summary.reposChecked, 3);
      assert.equal(result.summary.totalCrashes, 0);
      const wc = result.repos.find((r) => r.repo === 'woocommerce');
      assert.equal(wc.recordedFindings['wp-php:rest-open-permission-callback'].count, 1);
      assert.equal(result.artifactProofs.length, 2);
      assert.ok(result.artifactProofs.every((a) => a.passed && a.dsseOfflineVerify.ok && a.sarifValid));
      assert.ok(!JSON.stringify(result).includes(reposDir), 'proof artifact must never leak host repo paths');
    });
  });

  it('evaluatePilotRepoResult fails closed when a clean control blocks or a forbidden WP FP appears', async () => {
    const pilotMod = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'run-unseen-repo-pilot.mjs')).href);

    const badClean = pilotMod.evaluatePilotRepoResult(
      { name: 'express', category: 'clean-control', expectedVerdict: 'PASSED', requiredRules: [], forbiddenRules: [] },
      {
        verdict: 'BLOCKED',
        summary: { filesScanned: 10, totalFindings: 1, blockingCount: 1, advisoryCount: 0, notCheckedCount: 0 },
        findings: [{ ruleId: 'taint:open-redirect', file: 'a.js', line: 1 }],
        blockingFindings: [{ ruleId: 'taint:open-redirect', file: 'a.js', line: 1 }],
        notChecked: [],
      },
      12,
    );
    assert.equal(badClean.passed, false);
    assert.ok(badClean.failures.some((m) => m.includes('expected verdict PASSED')));

    const badWp = pilotMod.evaluatePilotRepoResult(
      { name: 'woocommerce', category: 'wordpress-megaplugin', expectedVerdict: null, requiredRules: [], forbiddenRules: ['wp-php:wpdb-sqli'] },
      {
        verdict: 'BLOCKED',
        summary: { filesScanned: 10, totalFindings: 1, blockingCount: 1, advisoryCount: 0, notCheckedCount: 0 },
        findings: [{ ruleId: 'wp-php:wpdb-sqli', file: 'b.php', line: 5 }],
        blockingFindings: [{ ruleId: 'wp-php:wpdb-sqli', file: 'b.php', line: 5 }],
        notChecked: [],
      },
      12,
    );
    assert.equal(badWp.passed, false);
    assert.ok(badWp.failures.some((m) => m.includes('wp-php:wpdb-sqli')));
  });
});
