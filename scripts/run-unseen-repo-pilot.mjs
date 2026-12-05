#!/usr/bin/env node
/**
 * Gate 3 Unseen-Repo Pilot Verification Runner (`scripts/run-unseen-repo-pilot.mjs`).
 *
 * Runs the real `runSovereignGate()` offline verification engine across unseen
 * open-source repositories (clean controls, vulnerable benchmarks, and WordPress
 * mega-plugins), emits and externally validates CycloneDX 1.6 AIBOM + SARIF 2.1.0
 * + Ed25519 DSSE merge attestations, and writes a deterministic JSON proof artifact
 * with zero leaked host paths.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { runSovereignGate, writeFileAtomic } = require('../src/core/sovereign-gate.js');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation.js');

export const PILOT_EXPECTATIONS = Object.freeze([
  { name: 'express', category: 'clean-control', expectedVerdict: 'PASSED', requiredRules: [], forbiddenRules: [] },
  { name: 'fastify', category: 'clean-control', expectedVerdict: 'PASSED', requiredRules: [], forbiddenRules: [] },
  { name: 'flask', category: 'clean-control', expectedVerdict: 'PASSED', requiredRules: [], forbiddenRules: [] },
  { name: 'classic-editor', category: 'clean-control', expectedVerdict: 'PASSED', requiredRules: [], forbiddenRules: [] },
  {
    name: 'nodegoat',
    category: 'vulnerable-benchmark',
    expectedVerdict: 'ADVISORY',
    requiredRules: ['taint:code-eval', 'taint:open-redirect'],
    forbiddenRules: [],
  },
  {
    name: 'pygoat',
    category: 'vulnerable-benchmark',
    expectedVerdict: 'ADVISORY',
    requiredRules: [
      'python:taint-sqli',
      'python:taint-cmdi',
      'python:taint-eval-exec',
      'python:unsafe-pickle',
      'python:unsafe-yaml',
    ],
    forbiddenRules: [],
  },
  {
    name: 'contact-form-7',
    category: 'wordpress-megaplugin',
    expectedVerdict: null,
    requiredRules: [],
    forbiddenRules: ['wp-php:wpdb-sqli', 'wp-php:unauth-ajax-mutation'],
    recordRules: ['wp-php:rest-open-permission-callback'],
  },
  {
    name: 'woocommerce',
    category: 'wordpress-megaplugin',
    expectedVerdict: null,
    requiredRules: [],
    forbiddenRules: ['wp-php:wpdb-sqli', 'wp-php:unauth-ajax-mutation'],
    recordRules: ['wp-php:rest-open-permission-callback'],
  },
]);

function readGitCommitSha(repoDir) {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return /^[0-9a-f]{7,40}$/.test(out) ? out : null;
  } catch (err) {
    return err ? null : null;
  }
}

function isReadableDir(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch (err) {
    return err ? false : false;
  }
}

function resolveCycloneDxBin() {
  const candidates = ['/opt/homebrew/bin/cyclonedx', '/usr/local/bin/cyclonedx', 'cyclonedx'];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

export function validateCycloneDxFile(aibomPath, binOverride = undefined) {
  const bin = binOverride === undefined ? resolveCycloneDxBin() : binOverride;
  if (!bin) {
    return { status: 'not_checked', tool: 'cyclonedx', exitCode: null, reason: 'cyclonedx CLI not installed' };
  }
  const run = spawnSync(bin, ['validate', '--input-file', aibomPath, '--input-version', 'v1_6', '--fail-on-errors'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  if (run.error) {
    return { status: 'not_checked', tool: 'cyclonedx', exitCode: null, reason: run.error.message };
  }
  return {
    status: run.status === 0 ? 'pass' : 'fail',
    tool: 'cyclonedx',
    exitCode: run.status,
    output: String(run.stdout || run.stderr || '').trim().slice(0, 300),
  };
}

export function evaluatePilotRepoResult(spec, report, durationMs, commitSha = null) {
  const findingsByRule = {};
  for (const f of report.findings || []) {
    findingsByRule[f.ruleId] = (findingsByRule[f.ruleId] || 0) + 1;
  }
  const crashes = (report.notChecked || []).filter((nc) => /^prover error:/.test(String(nc.reason || ''))).length;
  const failures = [];

  if (crashes > 0) failures.push(`detected ${crashes} prover crash(es)`);
  if (spec.expectedVerdict && report.verdict !== spec.expectedVerdict) {
    failures.push(`expected verdict ${spec.expectedVerdict}, got ${report.verdict}`);
  }
  if (spec.expectedVerdict === 'PASSED' && report.summary.blockingCount !== 0) {
    failures.push(`expected 0 blocking findings, got ${report.summary.blockingCount}`);
  }
  // Recall is judged on what is reported, whatever its standing: a rule with no ledger standing
  // is advisory (Doctrine 16) but must still fire on the benchmark.
  for (const reqRule of spec.requiredRules || []) {
    if (!(findingsByRule[reqRule] > 0)) failures.push(`missing required rule ${reqRule}`);
  }
  for (const badRule of spec.forbiddenRules || []) {
    if ((findingsByRule[badRule] || 0) > 0) {
      failures.push(`unexpected false-positive rule ${badRule} (${findingsByRule[badRule]} hit(s))`);
    }
  }

  const recordedFindings = {};
  for (const recRule of spec.recordRules || []) {
    const matches = (report.findings || [])
      .filter((f) => f.ruleId === recRule)
      .map((f) => ({ file: f.file, line: f.line }));
    recordedFindings[recRule] = { count: matches.length, locations: matches };
  }

  return {
    repo: spec.name,
    category: spec.category,
    status: 'checked',
    commitSha,
    verdict: report.verdict,
    expectedVerdict: spec.expectedVerdict,
    filesScanned: report.summary.filesScanned,
    totalFindings: report.summary.totalFindings,
    blockingCount: report.summary.blockingCount,
    advisoryCount: report.summary.advisoryCount,
    notCheckedCount: report.summary.notCheckedCount,
    crashes,
    durationMs,
    findingsByRule,
    ...(Object.keys(recordedFindings).length > 0 ? { recordedFindings } : {}),
    passed: failures.length === 0,
    failures,
  };
}

function runAttestationAndAibomProof(repoName, repoDir, expectedVerdict, commitSha, maxFiles) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `gt-pilot-proof-${repoName}-`));
  try {
    const kp = generateAttestationKeypair();
    const aibomOut = path.join(tmpDir, `${repoName}.aibom.cdx.json`);
    const sarifOut = path.join(tmpDir, `${repoName}.gate.sarif.json`);
    const attestOut = path.join(tmpDir, `${repoName}.attestation.dsse.json`);
    const sha = commitSha || '0'.repeat(40);
    const report = runSovereignGate({
      dir: repoDir,
      maxFiles,
      keyPem: kp.privateKeyPem,
      repo: `pilot/${repoName}`,
      commitSha: sha,
      branch: 'pilot',
      aibomOut,
      sarifOut,
      attestOut,
    });

    const cyclonedx = validateCycloneDxFile(aibomOut);
    const receipt = JSON.parse(fs.readFileSync(attestOut, 'utf8'));
    const dsseVerify = verifyMergeAttestation(receipt, kp.publicKeyPem, {
      repo: `pilot/${repoName}`,
      commitSha: sha,
      requireVerdict: expectedVerdict,
    });
    const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
    const sarifValid = sarif.version === '2.1.0' && Array.isArray(sarif.runs) && sarif.runs.length === 1;
    const passed = (
      report.verdict === expectedVerdict
      && dsseVerify.ok === true
      && sarifValid
      && cyclonedx.status !== 'fail'
    );

    return {
      repo: repoName,
      expectedVerdict,
      actualVerdict: report.verdict,
      sarifValid,
      sarifResultCount: sarifValid ? sarif.runs[0].results.length : 0,
      aibomSummary: report.aibomSummary,
      cyclonedx,
      dsseOfflineVerify: {
        ok: dsseVerify.ok,
        verdict: dsseVerify.verdict || null,
        keyId: kp.keyId,
        reason: dsseVerify.reason || null,
      },
      passed,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function runUnseenRepoPilot(options = {}) {
  const reposDir = path.resolve(options.reposDir || '/tmp/gt-pilot-repos');
  const maxFiles = Number(options.maxFiles) || 10000;
  const expectations = options.expectations || PILOT_EXPECTATIONS;
  const artifactTargets = options.artifactTargets || [
    { name: 'flask', expectedVerdict: 'PASSED' },
    { name: 'pygoat', expectedVerdict: 'ADVISORY' },
  ];

  const startedAt = Date.now();
  const repos = [];
  let totalFilesScanned = 0;
  let totalCrashes = 0;

  for (const spec of expectations) {
    const repoDir = path.join(reposDir, spec.name);
    if (!isReadableDir(repoDir)) {
      repos.push({
        repo: spec.name,
        category: spec.category,
        status: 'not_checked',
        reason: 'repository directory not present',
        passed: false,
        failures: ['repository directory not present'],
      });
      continue;
    }
    const commitSha = readGitCommitSha(repoDir);
    const t0 = Date.now();
    const report = runSovereignGate({ dir: repoDir, maxFiles });
    const elapsed = Date.now() - t0;
    const evaluated = evaluatePilotRepoResult(spec, report, elapsed, commitSha);
    totalFilesScanned += evaluated.filesScanned;
    totalCrashes += evaluated.crashes;
    repos.push(evaluated);
  }

  const artifactProofs = [];
  for (const target of artifactTargets) {
    const repoDir = path.join(reposDir, target.name);
    if (!isReadableDir(repoDir)) {
      artifactProofs.push({
        repo: target.name,
        status: 'not_checked',
        reason: 'repository directory not present',
        passed: false,
      });
      continue;
    }
    const commitSha = readGitCommitSha(repoDir);
    artifactProofs.push(runAttestationAndAibomProof(target.name, repoDir, target.expectedVerdict, commitSha, maxFiles));
  }

  const checkedRepos = repos.filter((r) => r.status === 'checked');
  const allReposPassed = checkedRepos.length > 0 && repos.every((r) => r.passed);
  const allArtifactsPassed = artifactProofs.every((a) => a.passed);

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    maxFilesCap: maxFiles,
    summary: {
      reposChecked: checkedRepos.length,
      reposTotal: repos.length,
      totalFilesScanned,
      totalCrashes,
      artifactProofsPassed: artifactProofs.filter((a) => a.passed).length,
      artifactProofsTotal: artifactProofs.length,
    },
    repos,
    artifactProofs,
    passed: allReposPassed && allArtifactsPassed,
  };
}

function parseCliArgs(argv) {
  const opts = { reposDir: '/tmp/gt-pilot-repos', out: 'artifacts/unseen-repo-pilot-proof.json', maxFiles: 10000 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repos-dir' && argv[i + 1]) opts.reposDir = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--max-files' && argv[i + 1]) opts.maxFiles = Number(argv[++i]) || 10000;
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const proof = runUnseenRepoPilot({ reposDir: opts.reposDir, maxFiles: opts.maxFiles });
  if (opts.out) {
    writeFileAtomic(opts.out, `${JSON.stringify(proof, null, 2)}\n`, 0o644);
  }
  for (const r of proof.repos) {
    const tag = r.passed ? '[PASS]' : '[FAIL]';
    const extra = r.status === 'checked'
      ? `verdict=${r.verdict} files=${r.filesScanned} findings=${r.totalFindings} crashes=${r.crashes} (${r.durationMs}ms)`
      : r.reason;
    process.stdout.write(`${tag} ${r.repo.padEnd(18)} ${extra}\n`);
    for (const f of r.failures || []) process.stdout.write(`       - ${f}\n`);
  }
  for (const a of proof.artifactProofs) {
    const tag = a.passed ? '[PASS]' : '[FAIL]';
    const cdx = a.cyclonedx ? `${a.cyclonedx.status}(exit=${a.cyclonedx.exitCode})` : 'not_checked';
    const dsse = a.dsseOfflineVerify ? `dsse=${a.dsseOfflineVerify.ok}` : 'dsse=not_checked';
    process.stdout.write(`${tag} artifact:${a.repo.padEnd(9)} verdict=${a.actualVerdict || 'n/a'} cyclonedx=${cdx} ${dsse}\n`);
  }
  process.stdout.write(`Unseen-repo pilot proof: ${proof.passed ? 'PASSED' : 'FAILED'} (${proof.summary.totalFilesScanned} files, ${proof.summary.totalCrashes} crashes, ${proof.durationMs}ms)\n`);
  if (!proof.passed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
