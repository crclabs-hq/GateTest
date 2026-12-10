'use strict';

// =============================================================================
// GT-S.30: the precision proof and the rule-standing ledger have ONE source,
// and an unproven rule is ADVISORY on every default path.
//
// Cause of the original mismatch (proven 0 of 141 vs proven 103 of 239):
// artifacts/precision-proof.json copied `ledgerCounts` at measurement time
// (commit 8dc66e17, 2026-11-27) and was never refreshed when
// website/app/data/rule-standing.json was regenerated. Nothing compared them.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'gatetest.js');
const sync = require(path.join(ROOT, 'scripts', 'precision-proof-ledger-sync.js'));

describe('GT-S.30 one generated source for ledger counts', () => {
  it('committed precision-proof ledgerCounts equal the rule-standing ledger tally', () => {
    const res = sync.checkProofLedger();
    assert.equal(res.status, 'ok', `${res.reason}: expected ${JSON.stringify(res.expected)} got ${JSON.stringify(res.actual)}; run node scripts/precision-proof-ledger-sync.js`);
  });

  it('control pair: a stale proof is reported as drift, a matching one as ok', () => {
    const dir = makeTempDir('gt-s30-');
    const ledgerPath = path.join(dir, 'ledger.json');
    const proofPath = path.join(dir, 'proof.json');
    const rules = [{ ruleId: 'a:b', standing: 'proven' }, { ruleId: 'a:c', standing: 'unproven' }];
    const counts = { proven: 1, warning: 0, unproven: 1, total: 2 };
    fs.writeFileSync(ledgerPath, JSON.stringify({ counts, rules }));
    fs.writeFileSync(proofPath, JSON.stringify({ ledgerCounts: { proven: 0, warning: 0, unproven: 2, total: 2 } }));
    assert.equal(sync.checkProofLedger({ ledgerPath, proofPath }).status, 'drift');
    sync.syncProofLedger({ ledgerPath, proofPath });
    assert.equal(sync.checkProofLedger({ ledgerPath, proofPath }).status, 'ok');
  });

  it('a ledger whose counts disagree with its own rules, or an unreadable source, never reads ok', () => {
    const dir = makeTempDir('gt-s30-bad-');
    const ledgerPath = path.join(dir, 'ledger.json');
    const proofPath = path.join(dir, 'proof.json');
    fs.writeFileSync(proofPath, '{}');
    fs.writeFileSync(ledgerPath, JSON.stringify({ counts: { proven: 5, warning: 0, unproven: 0, total: 5 }, rules: [{ ruleId: 'a:b', standing: 'proven' }] }));
    assert.equal(sync.checkProofLedger({ ledgerPath, proofPath }).status, 'drift');
    assert.equal(sync.checkProofLedger({ ledgerPath: path.join(dir, 'missing.json'), proofPath }).status, 'not_checked');
  });
});

function runCli(project, moduleName, envExtra = {}) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', NO_COLOR: '1', ...envExtra };
  delete env.GATETEST_ENFORCE_STANDING;
  delete env.GATETEST_STANDING_LEDGER;
  const rep = makeTempDir('gt-s30-rep-');
  const r = spawnSync(process.execPath, [BIN, '--project', project, '--report-dir', rep, '--module', moduleName, '--json'], {
    cwd: ROOT, env, encoding: 'utf8', timeout: 45000,
  });
  return { status: r.status, envelope: JSON.parse(String(r.stdout).trim()) };
}

function project(files) {
  const dir = makeTempDir('gt-s30-proj-');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

const UNPROVEN = { 'src/api.js': "export const API = 'http://localhost:3000/api';\n" }; // hardcodedUrl: unproven
const PROVEN = { 'app.py': `def run(x):\n    return ${['ev', 'al'].join('')}(x)\n` }; // python:eval: proven

describe('GT-S.30 unproven rule is ADVISORY, proven rule blocks (control pair)', () => {
  for (const [label, env] of [['CLI (plain)', {}], ['CI (GITHUB_ACTIONS=true CI=true)', { GITHUB_ACTIONS: 'true', CI: 'true' }]]) {
    it(`${label}: unproven stays advisory, proven blocks`, () => {
      const unproven = runCli(project(UNPROVEN), 'hardcodedUrl', env);
      assert.equal(unproven.status, 0);
      assert.equal(unproven.envelope.gateStatus, 'PASSED');
      assert.equal(unproven.envelope.counts.blocking, 0);
      assert.ok(unproven.envelope.counts.warnings >= 1, 'finding stays visible as advisory');
      const proven = runCli(project(PROVEN), 'python', env);
      assert.equal(proven.status, 1);
      assert.equal(proven.envelope.gateStatus, 'BLOCKED');
    });
  }

  it('MCP scan_local (behavioural): unproven stays advisory, proven blocks', async () => {
    const mcp = await import(path.join(ROOT, 'bin', 'gatetest-mcp.mjs'));
    const run = async (files, mod) => {
      const r = await mcp.handleScanLocal({ path: project(files), modules: [mod], format: 'full' });
      const body = r.content.map((c) => c.text).join('\n');
      const m = /```json\n([\s\S]*?)\n```/.exec(body);
      assert.ok(m, `full JSON present: ${body.slice(0, 200)}`);
      return JSON.parse(m[1]);
    };
    const unproven = await run(UNPROVEN, 'hardcodedUrl');
    assert.notEqual(unproven.gateStatus, 'BLOCKED', 'unproven rule must not block over MCP');
    const proven = await run(PROVEN, 'python');
    assert.equal(proven.gateStatus, 'BLOCKED', 'proven rule still blocks over MCP');
  });
});
