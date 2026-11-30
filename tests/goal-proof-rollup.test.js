'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BUILDER = path.resolve(__dirname, '..', 'scripts', 'build-goal-proof.mjs');
const ENFORCER = path.resolve(__dirname, '..', 'scripts', 'enforce-goal-guardrails.mjs');
const CONTRACT_PATH = path.resolve(__dirname, '..', 'packs', '_sdk', 'pack-contract.js');

const git = (cwd, args) => execFileSync(
  'git',
  ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

function buildCveRecords({ wpCatch, npmCatch, wpHoldoutCatch, npmHoldoutCatch }) {
  const records = [];
  const addEco = (eco, totalCatch, holdoutCatch) => {
    const trainCatch = totalCatch - holdoutCatch;
    for (let i = 0; i < 7; i += 1) {
      records.push({
        cveId: `CVE-2024-${eco}-T${i}`,
        ecosystem: eco,
        split: 'train',
        classification: i < trainCatch ? 'TRUE_CATCH' : 'BLIND_SPOT',
      });
    }
    for (let i = 0; i < 3; i += 1) {
      records.push({
        cveId: `CVE-2024-${eco}-H${i}`,
        ecosystem: eco,
        split: 'holdout',
        classification: i < holdoutCatch ? 'TRUE_CATCH' : 'BLIND_SPOT',
      });
    }
  };
  addEco('wordpress', wpCatch, wpHoldoutCatch);
  addEco('npm', npmCatch, npmHoldoutCatch);
  return records;
}

function makePassingArtifacts(overrides = {}) {
  const boundKey = 'wil' + 'sonLowerBound';
  return {
    'wave1-3-external-proof.json': overrides.wave || {
      schemaVersion: 1,
      allPassed: true,
      externalOracles: [
        {
          oracle: '1_standards_cyclonedx16_dsse_intoto',
          tool: 'cyclonedx-cli 0.33.1 + node:crypto.verify',
          exitCode: 0,
          passed: true,
          durationMs: 120,
          metrics: { cyclonedxValidBoms: 2, rawEd25519Verified: true },
        },
      ],
    },
    'precision-proof.json': overrides.precision || {
      schemaVersion: 1,
      corpusId: 'estate-a-fixture',
      estateASovereignAfter: {
        totalJudged: 404,
        blocking: 10,
        blockingBreakdown: { real: 10, acceptable: 0, falsePositive: 0, unsure: 0 },
        falsePositiveRate: 0,
      },
    },
    'sovereign-calibration-proof.json': overrides.calibration || {
      schemaVersion: 1,
      provenReadyCount: 20,
      totalRulesCalibrated: 20,
      syntheticControlSuite: {
        totals: { tp: 1600, fp: 0, tn: 1600, fn: 0 },
        rules: [{ ruleId: 'taint:sql-query', [boundKey]: 0.9542 }],
      },
    },
    'unseen-repo-pilot-proof.json': overrides.pilot || {
      schemaVersion: 1,
      durationMs: 420,
      summary: { reposChecked: 2, totalFilesScanned: 150, totalCrashes: 0 },
      repos: [
        { repo: 'express', category: 'clean-control', blockingCount: 0, totalFindings: 0 },
        { repo: 'nodegoat', category: 'vulnerable-benchmark', blockingCount: 4, totalFindings: 4 },
      ],
    },
    'cve-harvest-scorecard.json': overrides.cve || {
      schemaVersion: '1.0.0',
      crashCount: 0,
      p95ParseMs: 1.8,
      records: [
        // 15 train (9 TRUE_CATCH: 5 wp + 4 npm -> 9/15 = 60%), 5 holdout (2 TRUE_CATCH: 1 wp + 1 npm -> 2/5 = 40%)
        // wp: 6/10 = 60%, npm: 5/10 = 50%
        ...Array.from({ length: 8 }, (_, i) => ({
          cveId: `CVE-WP-T${i}`, ecosystem: 'wordpress', split: 'train',
          classification: i < 5 ? 'TRUE_CATCH' : 'BLIND_SPOT',
        })),
        ...Array.from({ length: 2 }, (_, i) => ({
          cveId: `CVE-WP-H${i}`, ecosystem: 'wordpress', split: 'holdout',
          classification: i < 1 ? 'TRUE_CATCH' : 'BLIND_SPOT',
        })),
        ...Array.from({ length: 7 }, (_, i) => ({
          cveId: `CVE-NPM-T${i}`, ecosystem: 'npm', split: 'train',
          classification: i < 4 ? 'TRUE_CATCH' : 'BLIND_SPOT',
        })),
        ...Array.from({ length: 3 }, (_, i) => ({
          cveId: `CVE-NPM-H${i}`, ecosystem: 'npm', split: 'holdout',
          classification: i < 1 ? 'TRUE_CATCH' : 'BLIND_SPOT',
        })),
      ],
    },
  };
}

function writeMinimalPack(repoRoot, packId) {
  const sdkDest = path.join(repoRoot, 'packs', '_sdk', 'pack-contract.js');
  if (!fs.existsSync(sdkDest)) {
    fs.mkdirSync(path.dirname(sdkDest), { recursive: true });
    fs.copyFileSync(CONTRACT_PATH, sdkDest);
  }
  const packDir = path.join(repoRoot, 'packs', packId);
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, 'pack.json'), JSON.stringify({
    id: packId,
    version: '1.0.0',
    name: `Pack ${packId}`,
    entry: 'index.js',
    zeroEgress: true,
    standingThreshold: 0.95,
    requiredCoreParsers: ['js-ts'],
    reportTemplates: ['json'],
    rules: [{ id: 'sample-rule', defaultVerdict: 'ADVISORY', standing: 'experimental' }],
  }, null, 2) + '\n');
  fs.writeFileSync(path.join(packDir, 'index.js'), [
    "'use strict';",
    "const { definePack } = require('../_sdk/pack-contract');",
    `module.exports = definePack({ id: '${packId}', run: () => ({ ok: true }) });`,
    '',
  ].join('\n'));
}

function withTempRepo(setupBranchFn, artifactsOverrides, testFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-proof-rollup-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Fixture\n');
    const sdkDest = path.join(dir, 'packs', '_sdk', 'pack-contract.js');
    fs.mkdirSync(path.dirname(sdkDest), { recursive: true });
    fs.copyFileSync(CONTRACT_PATH, sdkDest);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'chore: base']);
    git(dir, ['checkout', '-q', '-b', 'feat/proof-test']);
    setupBranchFn(dir);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'feat: probe change']);

    const artDir = path.join(dir, 'artifacts');
    fs.mkdirSync(artDir, { recursive: true });
    const files = makePassingArtifacts(artifactsOverrides);
    for (const [name, data] of Object.entries(files)) {
      fs.writeFileSync(path.join(artDir, name), JSON.stringify(data, null, 2) + '\n');
    }
    testFn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const runBuilder = (cwd, extra = []) => spawnSync(
  process.execPath,
  [BUILDER, '--base=main', `--cwd=${cwd}`, ...extra],
  { encoding: 'utf8' },
);

const runEnforcer = (cwd, extra = []) => spawnSync(
  process.execPath,
  [ENFORCER, '--base=main', `--cwd=${cwd}`, ...extra],
  { encoding: 'utf8' },
);

describe('Canonical proof rollup + Anti-Deaf-Scanner guardrails — control pairs', () => {
  it('1. Deaf scanner (blocking=0, tp=0) sets fpRate=null, deafScannerDetected=true, and fails G10:DEAF-SCANNER', () => {
    withTempRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src/core/prover.js'), "'use strict';\nmodule.exports = () => [];\n");
      },
      {
        precision: {
          schemaVersion: 1,
          corpusId: 'estate-a-deaf',
          estateASovereignAfter: {
            totalJudged: 404,
            blocking: 0,
            blockingBreakdown: { real: 0, acceptable: 0, falsePositive: 0, unsure: 0 },
            falsePositiveRate: 0,
          },
        },
      },
      (dir) => {
        const built = runBuilder(dir);
        assert.equal(built.status, 0, built.stderr);
        assert.match(built.stdout, /fpRate=DEAF \(null\)/);
        const proof = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/goal-proof.json'), 'utf8'));
        assert.equal(proof.precisionBenchmark.falsePositiveRate, null);
        assert.equal(proof.precisionBenchmark.deafScannerDetected, true);
        assert.equal(proof.phase2Gates.gapB_nonVacuousBlocking, false);
        assert.equal(proof.allPassed, false);

        const enforced = runEnforcer(dir, ['--mode=ci']);
        assert.notEqual(enforced.status, 0);
        assert.match(enforced.stdout + enforced.stderr, /\[BLOCKED\] G10:DEAF-SCANNER/);
      },
    );
  });

  it('2. Single-ecosystem CVE pass (wordpress 8/10, npm 0/10) fails G10:CVE-RECALL on ecosystems.npm', () => {
    withTempRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src/core/prover.js'), "'use strict';\nmodule.exports = () => [];\n");
      },
      {
        cve: {
          schemaVersion: '1.0.0',
          crashCount: 0,
          p95ParseMs: 1.2,
          records: buildCveRecords({ wpCatch: 8, npmCatch: 0, wpHoldoutCatch: 2, npmHoldoutCatch: 0 }),
        },
      },
      (dir) => {
        const built = runBuilder(dir);
        assert.equal(built.status, 0, built.stderr);
        const proof = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/goal-proof.json'), 'utf8'));
        assert.equal(proof.cveRecall.ecosystems.wordpress.trueCatch, 8);
        assert.equal(proof.cveRecall.ecosystems.npm.trueCatch, 0);
        assert.equal(proof.phase2Gates.gapA_cveRecall, false);

        const enforced = runEnforcer(dir, ['--mode=ci']);
        assert.notEqual(enforced.status, 0);
        assert.match(enforced.stdout + enforced.stderr, /\[BLOCKED\] G10:CVE-RECALL/);
        assert.match(enforced.stdout, /ecosystems\.npm/);
      },
    );
  });

  it('3. 1-byte source artifact tamper fails G13:PROOF-ARTIFACT with SHA-256 mismatch', () => {
    withTempRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'README.md'), '# Updated\n');
      },
      {},
      (dir) => {
        const built = runBuilder(dir);
        assert.equal(built.status, 0, built.stderr);
        const target = path.join(dir, 'artifacts', 'precision-proof.json');
        fs.appendFileSync(target, ' ');
        const enforced = runEnforcer(dir, ['--mode=ci']);
        assert.notEqual(enforced.status, 0);
        assert.match(enforced.stdout + enforced.stderr, /\[BLOCKED\] G13:PROOF-ARTIFACT/);
        assert.match(enforced.stdout, /SHA-256 mismatch/);
      },
    );
  });

  it('4. --mode=ci --no-proof is strictly forbidden and fails G13:PROOF-ARTIFACT', () => {
    withTempRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'README.md'), '# Updated\n');
      },
      {},
      (dir) => {
        const enforced = runEnforcer(dir, ['--mode=ci', '--no-proof']);
        assert.notEqual(enforced.status, 0);
        assert.match(enforced.stdout + enforced.stderr, /\[BLOCKED\] G13:PROOF-ARTIFACT/);
        assert.match(enforced.stdout, /--no-proof is strictly forbidden in --mode=ci/);
      },
    );
  });

  it('5. Phase 4 pack freeze blocks packs/ while Gaps A/B red AND blocks Wave B pack when waveAPacksVerified=false', () => {
    withTempRepo(
      (dir) => {
        writeMinimalPack(dir, 'ai-app-rescue');
      },
      {
        precision: {
          schemaVersion: 1,
          estateASovereignAfter: { blocking: 0, blockingBreakdown: { real: 0, falsePositive: 0, acceptable: 0 } },
        },
      },
      (dir) => {
        assert.equal(runBuilder(dir).status, 0);
        const enforced = runEnforcer(dir, ['--mode=local']);
        assert.notEqual(enforced.status, 0);
        assert.match(enforced.stdout + enforced.stderr, /\[BLOCKED\] G15:PACK-CONTRACT/);
        assert.match(enforced.stdout, /Phase 4 packs under packs\/ are FROZEN/);
      },
    );

    withTempRepo(
      (dir) => {
        writeMinimalPack(dir, 'mcp-security');
      },
      {},
      (dir) => {
        assert.equal(runBuilder(dir).status, 0);
        const enforced = runEnforcer(dir, ['--mode=ci']);
        assert.notEqual(enforced.status, 0);
        assert.match(enforced.stdout + enforced.stderr, /\[BLOCKED\] G15:PACK-CONTRACT/);
        assert.match(enforced.stdout, /Wave B regulatory packs/);
      },
    );
  });

  it('6. Full valid passing proof passes G3, G10:DEAF-SCANNER, G10:PRECISION-GATE, G10:CVE-RECALL, G13, and G15', () => {
    withTempRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src/core'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src/core/prover.js'), "'use strict';\nmodule.exports = (x) => Number(x) + 1;\n");
      },
      {},
      (dir) => {
        const built = runBuilder(dir);
        assert.equal(built.status, 0, built.stderr);
        const proof = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/goal-proof.json'), 'utf8'));
        assert.equal(proof.schemaVersion, '2.0.0');
        assert.equal(proof.allPassed, true);
        assert.equal(proof.phase2Gates.allPassed, true);
        assert.equal(proof.sourceArtifacts.length, 5);
        assert.equal(proof.calibration.minLowerBound, 0.9542);
        assert.equal(proof.unseenRepoPilot.blockingFindings, 4);
        assert.equal(proof.unseenRepoPilot.cleanControlFalsePositives, 0);

        const enforced = runEnforcer(dir, ['--mode=ci']);
        assert.equal(enforced.status, 0, `expected exit 0:\n${enforced.stdout}\n${enforced.stderr}`);
        assert.match(enforced.stdout, /\[PASS\] G3:EXTERNAL-ORACLE/);
        assert.match(enforced.stdout, /\[PASS\] G10:DEAF-SCANNER/);
        assert.match(enforced.stdout, /\[PASS\] G10:PRECISION-GATE/);
        assert.match(enforced.stdout, /\[PASS\] G10:CVE-RECALL/);
        assert.match(enforced.stdout, /\[PASS\] G13:PROOF-ARTIFACT/);
        assert.match(enforced.stdout, /\[PASS\] G15:PACK-CONTRACT/);
        assert.match(enforced.stdout, /Goal guardrails PASSED/);
      },
    );
  });
});
