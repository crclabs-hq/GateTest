'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');

const REPO_ROOT = path.resolve(__dirname, '..');
const VERIFIER = path.join(REPO_ROOT, 'scripts', 'verify-waveA-realworld.mjs');
const CONTRACT_SRC = path.join(REPO_ROOT, 'packs', '_sdk', 'pack-contract.js');

function runVerifier(args, tmpDir) {
  const childTmp = path.join(tmpDir, 'child-tmp');
  fs.mkdirSync(childTmp, { recursive: true });
  const res = spawnSync(process.execPath, [VERIFIER, ...args], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000,
    env: { ...process.env, ...tempDirEnv(childTmp) },
  });
  return { res, leaked: fs.readdirSync(childTmp) };
}

function writePack(packsDir, packId, entrySource, manifestOverrides = {}) {
  const packDir = path.join(packsDir, packId);
  fs.mkdirSync(packDir, { recursive: true });
  const manifest = {
    id: packId, version: '1.0.0', name: `Wave A Test Pack ${packId}`, entry: 'index.js',
    zeroEgress: true, standingThreshold: 0.95, requiredCoreParsers: ['js-ts'],
    reportTemplates: ['json', 'sarif'],
    rules: [{ id: `${packId}-rule`, defaultVerdict: 'ADVISORY', standing: 'experimental' }],
    ...manifestOverrides,
  };
  fs.writeFileSync(path.join(packDir, 'pack.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(packDir, 'index.js'), entrySource, 'utf8');
  return packDir;
}

function installSdk(packsDir) {
  const sdkDir = path.join(packsDir, '_sdk');
  fs.mkdirSync(sdkDir, { recursive: true });
  fs.copyFileSync(CONTRACT_SRC, path.join(sdkDir, 'pack-contract.js'));
}

describe('scripts/verify-waveA-realworld.mjs — Wave A external verification harness', () => {
  it('honesty control: reports NOT CHECKED and waveAPacksVerified=false on empty packs dir without Wave A packs', () => {
    const tmp = makeTempDir('gt-waveA-honesty-');
    try {
      const emptyPacks = path.join(tmp, 'empty-packs');
      installSdk(emptyPacks);
      const outPath = path.join(tmp, 'waveA-proof.json');
      const { res, leaked } = runVerifier(['--json', '--packs-dir', emptyPacks, '--out', outPath], tmp);
      assert.equal(res.status, 0, `expected exit 0:\n${res.stdout}\n${res.stderr}`);
      assert.deepEqual(leaked, [], `verifier leaked temp entries: ${leaked.join(', ')}`);

      const report = JSON.parse(res.stdout);
      const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(report.ok, true);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.waveAPacksVerified, false);
      assert.equal(report.contractAudit.ok, true);
      assert.equal(report.contractAudit.coreIsolation.ok, true);
      assert.deepEqual(report.packs.map((p) => [p.id, p.status, p.reason]), [
        ['ai-app-rescue', 'NOT CHECKED', 'pack-not-installed'],
        ['wordpress-agency', 'NOT CHECKED', 'pack-not-installed'],
        ['tech-dd-license', 'NOT CHECKED', 'pack-not-installed'],
      ]);
      assert.equal(written.waveAPacksVerified, false);
      assert.equal(written.summary.notChecked, 3);
      assert.equal(written.summary.crashes, 0);
    } finally { removeTempDir(tmp); }
  });

  it('positive control: validates contract-valid pack in temp --packs-dir cleanly with 0 leaked temp entries', () => {
    const tmp = makeTempDir('gt-waveA-valid-');
    try {
      const packsDir = path.join(tmp, 'packs');
      installSdk(packsDir);
      writePack(packsDir, 'ai-app-rescue', [
        "'use strict';", "const path = require('node:path');", "const { definePack } = require('../_sdk/pack-contract');",
        "module.exports = definePack({ id: 'ai-app-rescue', run(ctx) {",
        "  const files = ctx && typeof ctx.collectRepoFiles === 'function' ? ctx.collectRepoFiles(ctx.targetDir) : [];",
        "  const findings = [];",
        "  for (const f of files) {",
        "    if (f.relPath.endsWith('.js') && ctx && typeof ctx.analyzeJsCfgTaint === 'function') {",
        "      const res = ctx.analyzeJsCfgTaint(f.content, f.relPath);",
        "      const hits = Array.isArray(res) ? res : (res && Array.isArray(res.findings) ? res.findings : []);",
        "      if (hits.length > 0) {",
        "        findings.push({",
        "          ruleId: 'ai-app-rescue-rule', file: f.relPath, line: hits[0].line || 1,",
        "          severity: 'error', standing: 'blocking', decision: { effect: 'block', basis: 'cfg-taint' },",
        "          message: hits[0].message || 'tainted sink',",
        "        });",
        "      }",
        "    }",
        "  }",
        "  return { verdict: findings.length > 0 ? 'BLOCKED' : 'PASSED', filesScanned: files.length || 1, findings, target: path.basename(ctx.targetDir || '.') };",
        '} });',
      ].join('\n') + '\n', {
        rules: [{ id: 'ai-app-rescue-rule', defaultVerdict: 'BLOCKED', standing: 'proven' }],
      });
      const { res, leaked } = runVerifier(['--json', '--packs-dir', packsDir], tmp);
      // Phase 1: the pack declares standing "proven" itself, but no ledger judged the rule, so the
      // audit reports the positive control as advisory. The harness must say so (non-zero), not pass.
      assert.notEqual(res.status, 0, `a self-declared pack must not verify:\n${res.stdout}\n${res.stderr}`);
      assert.deepEqual(leaked, [], `verifier leaked temp entries: ${leaked.join(', ')}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.waveAPacksVerified, false);
      assert.match(report.packs[0].reason, /positive-verdict=ADVISORY/);
      assert.equal(report.contractAudit.ok, true);
      assert.equal(report.contractAudit.packs.length, 1);
      assert.equal(report.contractAudit.packs[0].ok, true);
      const rescue = report.packs.find((p) => p.id === 'ai-app-rescue');
      assert.equal(rescue.contract.ok, true);
      assert.ok(rescue.loc > 0 && rescue.loc <= 1000);
      assert.ok(rescue.cyclonedx && (rescue.cyclonedx.status === 'PASSED' || rescue.cyclonedx.status === 'NOT CHECKED'));
      assert.equal(rescue.crashes, 0);
    } finally { removeTempDir(tmp); }
  });

  it('contract-violation control: fails closed when a pack imports banned node:fs', () => {
    const tmp = makeTempDir('gt-waveA-banned-');
    try {
      const packsDir = path.join(tmp, 'packs');
      installSdk(packsDir);
      writePack(packsDir, 'ai-app-rescue', [
        "'use strict';", "const fs = require('node:fs');", "const { definePack } = require('../_sdk/pack-contract');",
        "module.exports = definePack({ id: 'ai-app-rescue', run() { return { ok: Boolean(fs), findings: [] }; } });",
      ].join('\n') + '\n');
      const { res, leaked } = runVerifier(['--json', '--packs-dir', packsDir], tmp);
      assert.equal(res.status, 1, `expected fail-closed exit 1:\n${res.stdout}\n${res.stderr}`);
      assert.deepEqual(leaked, [], `verifier leaked temp entries: ${leaked.join(', ')}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.waveAPacksVerified, false);
      assert.equal(report.contractAudit.ok, false);
      assert.match(report.contractAudit.violations.join('\n'), /banned Node builtin.*node:fs/i);
      const rescue = report.packs.find((p) => p.id === 'ai-app-rescue');
      assert.equal(rescue.status, 'BLOCKED');
      assert.equal(rescue.reason, 'pack-contract-violation');
      assert.equal(rescue.contract.ok, false);
    } finally { removeTempDir(tmp); }
  });

  it('Wave A LOC ceiling control: fails closed when ai-app-rescue exceeds 1,000 effective LOC', () => {
    const tmp = makeTempDir('gt-waveA-loc-');
    try {
      const packsDir = path.join(tmp, 'packs');
      installSdk(packsDir);
      const body = Array.from({ length: 1005 }, (_, i) => `const ruleWeight${i} = ${i};`).join('\n');
      writePack(packsDir, 'ai-app-rescue', `'use strict';\n${body}\nmodule.exports = { id: 'ai-app-rescue', run: () => ({ verdict: 'PASSED', findings: [], v: ruleWeight0 }) };\n`);
      const { res, leaked } = runVerifier(['--json', '--packs-dir', packsDir], tmp);
      assert.equal(res.status, 1, `expected fail-closed exit 1:\n${res.stdout}\n${res.stderr}`);
      assert.deepEqual(leaked, [], `verifier leaked temp entries: ${leaked.join(', ')}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.waveAPacksVerified, false);
      const rescue = report.packs.find((p) => p.id === 'ai-app-rescue');
      assert.equal(rescue.status, 'BLOCKED');
      assert.match(rescue.contract.violations.join('\n'), /exceeds Wave A ceiling 1000/i);
    } finally { removeTempDir(tmp); }
  });
});
