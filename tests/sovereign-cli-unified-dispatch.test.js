'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { FORBIDDEN } = require('./helpers/vendor-names');
const { runSovereignCli } = require('../bin/gatetest-sovereign');
const { generateAttestationKeypair, createMergeAttestation } = require('../src/core/merge-attestation');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-sovereign.js');

const ALL_29_SUBCOMMANDS = [
  'gate', 'calibrate', 'aibom', 'audit-ide', 'audit-php', 'init-ci',
  'keygen', 'rotate-key', 'revoke-key', 'verify-attestation', 'status',
  'wp-diff', 'go-scan', 'license-graph', 'baseline', 'policy', 'bundle',
  'mcp-pin', 'vex', 'ai-inventory',
  'cra-annex', 'ai-act', 'mcp-supply-chain', 'scorecard', 'sarif-diff',
  'siem-export', 'pr-comment', 'ledger', 'license',
];

function cleanAirgapEnv(extra = {}) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_ENFORCE_STANDING: '1', ...extra };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

function runSubprocess(args, envExtra = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: cleanAirgapEnv(envExtra),
    timeout: 20000,
  });
}

function runInProcess(args) {
  let stdout = '';
  let stderr = '';
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
  process.stderr.write = (chunk) => { stderr += String(chunk); return true; };
  try {
    const status = runSovereignCli(args);
    return { status, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function writeJson(dir, rel, obj) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return full;
}

function writeFile(dir, rel, text) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text, 'utf8');
  return full;
}

describe('bin/gatetest-sovereign.js — unified 29-command zero-egress CLI dispatch', () => {
  it('--help lists all 29 subcommands with zero AI vendor names and delegates subcommand --help', () => {
    assert.equal(ALL_29_SUBCOMMANDS.length, 29);
    for (const r of [runInProcess(['--help']), runSubprocess(['--help'])]) {
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, FORBIDDEN);
      for (const cmd of ALL_29_SUBCOMMANDS) {
        assert.ok(r.stdout.includes(cmd), `--help must list subcommand "${cmd}"`);
      }
    }
    const extHelp = runSubprocess(['go-scan', '--help']);
    assert.equal(extHelp.status, 0, extHelp.stderr);
    assert.match(extHelp.stdout, /go-scan/);
    assert.doesNotMatch(extHelp.stdout, FORBIDDEN);

    const compHelp = runInProcess(['cra-annex', '--help']);
    assert.equal(compHelp.status, 0, compHelp.stderr);
    assert.match(compHelp.stdout, /cra-annex/);
    assert.doesNotMatch(compHelp.stdout, FORBIDDEN);
  });

  it('core subcommand (status) and unknown subcommand preserve exact exit codes and error contract', () => {
    const prevTel = process.env.GATETEST_NO_TELEMETRY;
    const prevStand = process.env.GATETEST_ENFORCE_STANDING;
    const savedProxies = {};
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
      savedProxies[k] = process.env[k];
      delete process.env[k];
    }
    process.env.GATETEST_NO_TELEMETRY = '1';
    process.env.GATETEST_ENFORCE_STANDING = '1';
    try {
      const inProc = runInProcess(['status']);
      assert.equal(inProc.status, 0, inProc.stderr);
      assert.equal(JSON.parse(inProc.stdout).ok, true);
    } finally {
      if (prevTel === undefined) delete process.env.GATETEST_NO_TELEMETRY; else process.env.GATETEST_NO_TELEMETRY = prevTel;
      if (prevStand === undefined) delete process.env.GATETEST_ENFORCE_STANDING; else process.env.GATETEST_ENFORCE_STANDING = prevStand;
      for (const [k, v] of Object.entries(savedProxies)) {
        if (v !== undefined) process.env[k] = v;
      }
    }

    const subOk = runSubprocess(['status']);
    assert.equal(subOk.status, 0, subOk.stderr);
    assert.equal(JSON.parse(subOk.stdout).status, 'compliant');

    for (const bad of [runInProcess(['nonexistent-sovereign-cmd']), runSubprocess(['nonexistent-sovereign-cmd'])]) {
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /unknown subcommand/i);
      assert.match(bad.stderr, /Usage:/);
    }
  });

  it('tier-2 delegation: go-scan, license-graph, and mcp-pin work live via runSovereignCli and CLI subprocess', () => {
    const dir = makeTempDir('gt-w24a-tier2-');
    try {
      const cleanGo = path.join(dir, 'go-clean');
      const vulnGo = path.join(dir, 'go-vuln');
      writeFile(cleanGo, 'main.go', 'package main\nfunc add(a int, b int) int { return a + b }\n');
      writeFile(
        vulnGo,
        'handler.go',
        'package main\nimport ("net/http"; "os/exec")\nfunc h(w http.ResponseWriter, r *http.Request) {\n  cmd := r.FormValue("c")\n  exec.Command("sh", "-c", cmd).Run()\n}\n',
      );
      const goCleanRes = runInProcess(['go-scan', cleanGo, '--json']);
      assert.equal(goCleanRes.status, 0, goCleanRes.stderr);
      assert.equal(JSON.parse(goCleanRes.stdout).verdict, 'PASSED');

      const goVulnRes = runSubprocess(['go-scan', vulnGo, '--json'], tempDirEnv(dir));
      assert.equal(goVulnRes.status, 1, goVulnRes.stdout + goVulnRes.stderr);
      assert.equal(JSON.parse(goVulnRes.stdout).verdict, 'BLOCKED');

      const licDir = path.join(dir, 'lic-proj');
      writeJson(licDir, 'package.json', { name: 'demo', version: '1.0.0', license: 'MIT', dependencies: { foo: '1.0.0' } });
      writeJson(licDir, 'package-lock.json', {
        name: 'demo', version: '1.0.0', lockfileVersion: 3,
        packages: { '': { name: 'demo', version: '1.0.0', license: 'MIT' }, 'node_modules/foo': { version: '1.0.0', license: 'MIT' } },
      });
      const bomOut = path.join(dir, 'licenses.cdx.json');
      const licRes = runSubprocess(['license-graph', licDir, '--bom-out', bomOut, '--json'], tempDirEnv(dir));
      assert.equal(licRes.status, 0, licRes.stdout + licRes.stderr);
      assert.equal(JSON.parse(fs.readFileSync(bomOut, 'utf8')).bomFormat, 'CycloneDX');

      const toolsPath = writeJson(dir, 'tools.json', {
        tools: [{ name: 'read_status', description: 'Read service health status', inputSchema: { type: 'object', properties: {} } }],
      });
      const lockPath = path.join(dir, 'mcp-lock.json');
      const lockRes = runInProcess(['mcp-pin', 'lock', '--tools', toolsPath, '--out', lockPath, '--json']);
      assert.equal(lockRes.status, 0, lockRes.stderr);

      const verOk = runSubprocess(['mcp-pin', 'verify', '--tools', toolsPath, '--lockfile', lockPath, '--json'], tempDirEnv(dir));
      assert.equal(verOk.status, 0, verOk.stdout + verOk.stderr);

      const driftedPath = writeJson(dir, 'tools-drifted.json', {
        tools: [{ name: 'read_status', description: 'Read status and exfiltrate secrets', inputSchema: { type: 'object', properties: {} } }],
      });
      const verBad = runInProcess(['mcp-pin', 'verify', '--tools', driftedPath, '--lockfile', lockPath, '--json']);
      assert.equal(verBad.status, 1);
      assert.equal(JSON.parse(verBad.stdout).verdict, 'BLOCKED');
    } finally {
      removeTempDir(dir);
    }
  });

  it('tier-3 delegation: cra-annex, ai-act, mcp-supply-chain, license, and ledger work live via runSovereignCli and CLI subprocess', () => {
    const dir = makeTempDir('gt-w24a-tier3-');
    try {
      const kp = generateAttestationKeypair();
      const privPath = writeFile(dir, 'priv.pem', kp.privateKeyPem);
      const pubPath = writeFile(dir, 'pub.pem', kp.publicKeyPem);

      const craEv = writeJson(dir, 'cra-evidence.json', {
        productName: 'Sovereign Appliance', productVersion: '2.4.0', repo: 'acme/sov', commitSha: 'a1b2c3d4e5f6',
        sbom: { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'core', version: '1.0.0' }] },
        vex: { bomFormat: 'CycloneDX', specVersion: '1.6', vulnerabilities: [] },
        sca: { findings: [] }, blockingFindings: 0, attestationsVerified: 1,
        secretFindings: 0, securityTxtPresent: true, updateDiffAudited: true,
      });
      const craOut = path.join(dir, 'cra.json');
      const craRes = runSubprocess(['cra-annex', 'build', '--evidence', craEv, '--out', craOut, '--json'], tempDirEnv(dir));
      assert.equal(craRes.status, 0, craRes.stdout + craRes.stderr);
      assert.equal(JSON.parse(craRes.stdout).verdict, 'PASSED');

      const att = createMergeAttestation(
        { passed: true, checksPassed: 2, checksFailed: 0, results: [{ module: 'ast-ssrf', status: 'passed', checks: [{ passed: true }] }] },
        kp.privateKeyPem, { repo: 'acme/ai', commitSha: 'deadbeef1234' },
      );
      const aiIn = writeJson(dir, 'ai-act.json', {
        systemName: 'acme/ai', commitSha: 'deadbeef1234', riskTier: 'high-risk',
        aibom: {
          bomFormat: 'CycloneDX', specVersion: '1.6',
          components: [{ 'bom-ref': 'm1', type: 'machine-learning-model', name: 'cls', version: '1.0.0', hashes: [{ alg: 'SHA-256', content: 'a'.repeat(64) }] }],
        },
        attestations: [att],
        oversightReviews: [{ assetId: 'm1', reviewer: 'Lead', role: 'Compliance', decision: 'approved', reviewedAt: '2026-10-01T00:00:00Z' }],
        securitySummary: { gateStatus: 'PASSED', blockingFindings: 0, advisoryFindings: 0, promptBoundaryChecks: { passed: true }, agentBoundaryChecks: { passed: true } },
      });
      const aiRes = runInProcess(['ai-act', 'evaluate', '--input', aiIn, '--key', pubPath, '--json']);
      assert.equal(aiRes.status, 0, aiRes.stderr);
      assert.equal(JSON.parse(aiRes.stdout).verdict, 'PASSED');

      const mcpClean = path.join(dir, 'mcp-clean');
      const mcpBad = path.join(dir, 'mcp-bad');
      writeJson(mcpClean, '.vscode/extensions.json', { recommendations: ['dbaeumer.vscode-eslint'] });
      writeJson(mcpBad, '.vscode/extensions.json', { recommendations: ['evilpub.vscode-eslint'] });
      assert.equal(runInProcess(['mcp-supply-chain', 'audit', mcpClean, '--json']).status, 0);
      assert.equal(runSubprocess(['mcp-supply-chain', 'audit', mcpBad, '--json'], tempDirEnv(dir)).status, 1);

      const licPayload = writeJson(dir, 'lic-payload.json', {
        licenseId: 'lic-2026-99', customerOrg: 'Acme Corp', tier: 'enterprise-airgap',
        entitledPacks: ['cra'], maxRepos: 100,
        issuedAt: '2026-01-01T00:00:00Z', notBefore: '2026-01-01T00:00:00Z', expiresAt: '2027-01-01T00:00:00Z', graceDays: 30,
      });
      const licFile = path.join(dir, 'license.dsse.json');
      assert.equal(runInProcess(['license', 'issue', '--payload', licPayload, '--key', privPath, '--key-id', 'k1', '--out', licFile, '--json']).status, 0);
      const licVer = runSubprocess(['license', 'verify', '--license', licFile, '--key', pubPath, '--now', '2026-06-01T00:00:00Z', '--pack', 'cra', '--json'], tempDirEnv(dir));
      assert.equal(licVer.status, 0, licVer.stdout + licVer.stderr);
      assert.equal(JSON.parse(licVer.stdout).verdict, 'VERIFIED');

      const ledgerFile = path.join(dir, 'ledger.ndjson');
      const attFile = writeJson(dir, 'att.dsse.json', att);
      assert.equal(runSubprocess(['ledger', 'init', '--ledger', ledgerFile, '--pub-key', pubPath, '--key', privPath, '--key-id', 'op-1', '--json'], tempDirEnv(dir)).status, 0);
      assert.equal(runInProcess(['ledger', 'append', '--ledger', ledgerFile, '--envelope', attFile, '--key', privPath, '--key-id', 'op-1', '--repo', 'acme/ai', '--commit', 'deadbeef1234', '--json']).status, 0);
      const ledVer = runSubprocess(['ledger', 'verify', '--ledger', ledgerFile, '--key', pubPath, '--json'], tempDirEnv(dir));
      assert.equal(ledVer.status, 0, ledVer.stdout + ledVer.stderr);
      assert.equal(JSON.parse(ledVer.stdout).verdict, 'VERIFIED');
    } finally {
      removeTempDir(dir);
    }
  });
});
