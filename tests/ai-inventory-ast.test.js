'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const {
  inventoryAiAssets,
  inventoryAiDirectory,
  buildOversightTransparencyLog,
  buildExtendedAibom,
} = require('../src/core/ai-inventory-ast');
const {
  generateAttestationKeypair,
  createMergeAttestation,
} = require('../src/core/merge-attestation');

function tempDirEnv(dir) {
  return { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir };
}

function findCycloneDxBin() {
  const probeTmp = makeTempDir('gt-ai-inv-probe-');
  try {
    for (const bin of ['/opt/homebrew/bin/cyclonedx', 'cyclonedx']) {
      const probe = spawnSync(bin, ['--version'], { stdio: 'ignore', env: tempDirEnv(probeTmp) });
      if (probe.status === 0) return bin;
    }
    return null;
  } finally {
    removeTempDir(probeTmp);
  }
}

const CYCLONEDX_BIN = findCycloneDxBin();

function validateCycloneDxV16(bom, tmpDir, fileName = 'aibom.cdx.json') {
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert.equal(bom.specVersion, '1.6');
  assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal('summary' in bom, false);
  assert.equal('notChecked' in bom, false);
  if (!CYCLONEDX_BIN) return null;
  const outPath = path.join(tmpDir, fileName);
  fs.writeFileSync(outPath, JSON.stringify(bom, null, 2), 'utf8');
  return execFileSync(
    CYCLONEDX_BIN,
    ['validate', '--input-file', outPath, '--input-version', 'v1_6', '--fail-on-errors'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: tempDirEnv(tmpDir) },
  ).trim();
}

describe('Wave 12J: Multi-Language AI Inventory, Oversight Log & Extended CycloneDX 1.6 AIBOM', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-ai-inv-'); });
  afterEach(() => { removeTempDir(tmp); });

  it('positive control: inventories JS/TS + Python imports, local .gguf weight, prompt template, and .mcp.json, verifies Ed25519 oversight log, and passes cyclonedx validate v1_6', () => {
    const repoDir = path.join(tmp, 'ml-service');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'ml'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'models'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'prompts'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'node_modules', 'ignored-pkg'), { recursive: true });

    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
      name: 'ml-service',
      version: '1.0.0',
      dependencies: {
        '@modelcontextprotocol/sdk': '^1.32.0',
        langchain: '^0.3.12',
        express: '^4.21.0',
      },
    }));
    fs.writeFileSync(path.join(repoDir, 'requirements.txt'), [
      '# Runtime inference stack',
      'transformers==4.47.0',
      'torch>=2.5.0',
      'fastapi==0.115.0',
    ].join('\n'));
    fs.writeFileSync(path.join(repoDir, 'src', 'orchestrator.ts'), [
      "import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';",
      "import { RunnableSequence } from 'langchain/schema/runnable';",
      "export function boot(name: string): string { return `${name}:${Boolean(McpServer && RunnableSequence)}`; }",
    ].join('\n'));
    fs.writeFileSync(path.join(repoDir, 'ml', 'inference.py'), [
      '# import vllm  <-- comment must not be counted',
      'import torch',
      'from transformers import AutoModelForCausalLM',
      'NOTE = "import ollama"',
    ].join('\n'));

    const weightBytes = Buffer.from('GGUF\x03\x00\x00\x00synthetic-model-weights-v1');
    const expectedWeightSha = crypto.createHash('sha256').update(weightBytes).digest('hex');
    fs.writeFileSync(path.join(repoDir, 'models', 'triage-q4.gguf'), weightBytes);

    const promptText = 'Classify incoming tickets by severity and return strict JSON.\n';
    const expectedPromptSha = crypto.createHash('sha256').update(promptText).digest('hex');
    fs.writeFileSync(path.join(repoDir, 'prompts', 'triage.prompt'), promptText);

    fs.writeFileSync(path.join(repoDir, '.mcp.json'), JSON.stringify({
      mcpServers: {
        verificationGate: { command: 'node', args: ['bin/server.js'] },
      },
    }));
    // Excluded dir file must never be scanned
    fs.writeFileSync(path.join(repoDir, 'node_modules', 'ignored-pkg', 'index.js'), "require('litellm');\n");

    const inv = inventoryAiDirectory(repoDir);
    assert.deepEqual(inv.notChecked, []);
    assert.ok(inv.summary.assetClassesPresent.includes('js-ts-sdk-import'));
    assert.ok(inv.summary.assetClassesPresent.includes('python-sdk-import'));
    assert.ok(inv.summary.assetClassesPresent.includes('manifest-package'));
    assert.ok(inv.summary.assetClassesPresent.includes('model-weight'));
    assert.ok(inv.summary.assetClassesPresent.includes('prompt-template'));
    assert.ok(inv.summary.assetClassesPresent.includes('agent-config'));

    const pkgNames = inv.packages.map((p) => p.name);
    assert.ok(pkgNames.includes('@modelcontextprotocol/sdk'));
    assert.ok(pkgNames.includes('langchain'));
    assert.ok(pkgNames.includes('transformers'));
    assert.ok(pkgNames.includes('torch'));
    assert.ok(!pkgNames.includes('express'), 'non-AI package must not appear');
    assert.ok(!pkgNames.includes('vllm'), 'commented Python import must not appear');
    assert.ok(!pkgNames.includes('ollama'), 'string-literal Python import must not appear');
    assert.ok(!pkgNames.includes('litellm'), 'node_modules file must be excluded');

    assert.equal(inv.modelWeights.length, 1);
    assert.equal(inv.modelWeights[0].path, 'models/triage-q4.gguf');
    assert.equal(inv.modelWeights[0].sha256, expectedWeightSha);

    assert.equal(inv.promptTemplates.length, 1);
    assert.equal(inv.promptTemplates[0].path, 'prompts/triage.prompt');
    assert.equal(inv.promptTemplates[0].sha256, expectedPromptSha);

    assert.equal(inv.agentConfigs.length, 1);
    assert.equal(inv.agentConfigs[0].path, '.mcp.json');
    assert.deepEqual(inv.agentConfigs[0].servers, ['verificationGate']);

    // Signed Ed25519 DSSE merge attestation -> verified human oversight transparency log
    const kp = generateAttestationKeypair();
    const envelope = createMergeAttestation(
      { gateStatus: 'PASSED', passed: true, results: [{ module: 'security', checks: [{ name: 'security:ast', passed: true }] }] },
      kp.privateKeyPem,
      { repo: 'acme/ml-service', commitSha: 'a1b2c3d4e5f6' },
    );
    const oversight = buildOversightTransparencyLog(inv, [
      { id: 'merge-rcpt-1', envelope, publicKeyPem: kp.publicKeyPem, expected: { repo: 'acme/ml-service', commitSha: 'a1b2c3d4e5f6' } },
    ]);
    assert.equal(oversight.verdict, 'PASSED');
    assert.equal(oversight.tamperedDetected, false);
    assert.equal(oversight.oversightVerifiedCount, inv.summary.totalAssets);
    assert.equal(oversight.unattestedAssetCount, 0);
    assert.equal(oversight.euAiActControls.article12RecordKeeping.status, 'PASSED');
    assert.equal(oversight.euAiActControls.article14HumanOversight.status, 'PASSED');

    // Extended CycloneDX 1.6 AIBOM validated externally by official cyclonedx CLI
    const aibom = buildExtendedAibom(inv, { oversightLog: oversight, projectName: 'ml-service' });
    assert.equal(aibom.bomFormat, 'CycloneDX');
    assert.equal(aibom.specVersion, '1.6');
    const types = new Set(aibom.components.map((c) => c.type));
    assert.ok(types.has('library'));
    assert.ok(types.has('machine-learning-model'));
    assert.ok(types.has('data'));
    assert.ok(types.has('file'));
    assert.ok(aibom.components.every((c) => c.properties.some((p) => p.name === 'gatetest:aibom:oversight' && p.value === 'verified')));

    const cliOut = validateCycloneDxV16(aibom, tmp, 'positive.cdx.json');
    if (cliOut !== null) assert.match(cliOut, /valid/i);
  });

  it('negative control 1: plain non-AI web app yields 0 AI assets and clean empty AIBOM passes cyclonedx validate v1_6', () => {
    const repoDir = path.join(tmp, 'plain-web');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({
      name: 'plain-web',
      version: '1.0.0',
      dependencies: { express: '^4.21.0', lodash: '^4.17.21' },
    }));
    fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), [
      "const express = require('express');",
      '// const langchain = require("langchain");',
      'const label = "import torch from transformers";',
      'module.exports = { express, label };',
    ].join('\n'));
    fs.writeFileSync(path.join(repoDir, 'src', 'helper.py'), 'import json\nfrom pathlib import Path\n');

    const inv = inventoryAiDirectory(repoDir);
    assert.equal(inv.summary.totalAssets, 0);
    assert.deepEqual(inv.packages, []);
    assert.deepEqual(inv.modelWeights, []);
    assert.deepEqual(inv.promptTemplates, []);
    assert.deepEqual(inv.agentConfigs, []);

    const oversight = buildOversightTransparencyLog(inv, []);
    assert.equal(oversight.verdict, 'PASSED');
    assert.equal(oversight.totalAssets, 0);
    assert.equal(oversight.unattestedAssetCount, 0);

    const aibom = buildExtendedAibom(inv, { oversightLog: oversight, projectName: 'plain-web' });
    assert.equal(aibom.components.length, 0);
    const cliOut = validateCycloneDxV16(aibom, tmp, 'empty.cdx.json');
    if (cliOut !== null) assert.match(cliOut, /valid/i);
  });

  it('negative control 2: tampered DSSE attestation is rejected fail-closed in oversight log', () => {
    const inv = inventoryAiAssets([
      { path: 'src/run.js', content: "import { streamText } from 'ai';\nexport const fn = streamText;\n" },
      { path: 'prompts/system.jinja2', content: 'Follow policy strictly.' },
    ]);
    assert.equal(inv.summary.totalAssets, 2);

    const kp = generateAttestationKeypair();
    const envelope = createMergeAttestation(
      { gateStatus: 'BLOCKED', passed: false, results: [{ module: 'security', checks: [{ name: 'security:sqli', passed: false, severity: 'error' }] }] },
      kp.privateKeyPem,
      { repo: 'acme/app', commitSha: 'deadbeef01' },
    );

    // Tamper payload verdict BLOCKED -> PASSED without re-signing
    const tampered = JSON.parse(JSON.stringify(envelope));
    const stmt = JSON.parse(Buffer.from(tampered.payload, 'base64').toString('utf8'));
    stmt.predicate.verdict = 'PASSED';
    tampered.payload = Buffer.from(JSON.stringify(stmt), 'utf8').toString('base64');

    const oversight = buildOversightTransparencyLog(inv, [
      { id: 'tampered-1', envelope: tampered, publicKeyPem: kp.publicKeyPem },
    ]);
    assert.equal(oversight.tamperedDetected, true);
    assert.equal(oversight.oversightVerifiedCount, 0);
    assert.equal(oversight.unattestedAssetCount, 2);
    assert.equal(oversight.rejectedAttestationCount, 1);
    assert.equal(oversight.verifiedAttestationCount, 0);
    assert.notEqual(oversight.verdict, 'PASSED');
    assert.equal(oversight.verdict, 'ADVISORY');
    assert.equal(oversight.euAiActControls.article14HumanOversight.status, 'ADVISORY');
    assert.ok(oversight.assetStatus.every((a) => a.oversight === 'unattested'));
  });

  it('honesty & safety: missing public key yields NOT CHECKED, symlinks are skipped fail-closed, and pyproject.toml is parsed', () => {
    const repoDir = path.join(tmp, 'py-repo');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'pyproject.toml'), [
      '[project]',
      'name = "py-agent"',
      'dependencies = ["onnxruntime>=1.19.0", "mcp>=1.2.0"]',
    ].join('\n'));
    const realTarget = path.join(tmp, 'outside.gguf');
    fs.writeFileSync(realTarget, 'outside-weight');
    fs.symlinkSync(realTarget, path.join(repoDir, 'linked.gguf'));

    const inv = inventoryAiDirectory(repoDir);
    assert.ok(inv.packages.some((p) => p.name === 'onnxruntime'));
    assert.ok(inv.packages.some((p) => p.name === 'mcp'));
    assert.equal(inv.modelWeights.length, 0, 'symlinked weight file must not be followed');
    assert.ok(inv.notChecked.some((n) => n.path === 'linked.gguf' && /symlink/i.test(n.reason)));

    const kp = generateAttestationKeypair();
    const env = createMergeAttestation({ gateStatus: 'PASSED', passed: true, results: [] }, kp.privateKeyPem);
    const noKeyLog = buildOversightTransparencyLog(inv, [{ envelope: env, publicKeyPem: null }]);
    assert.equal(noKeyLog.verdict, 'NOT CHECKED');
    assert.equal(noKeyLog.notCheckedAttestationCount, 1);
    assert.equal(noKeyLog.oversightVerifiedCount, 0);
  });

  it('external cyclonedx CLI validates emitted v1.6 AIBOMs (honest NOT CHECKED skip if binary absent)', (t) => {
    if (!CYCLONEDX_BIN) return t.skip('NOT CHECKED: cyclonedx CLI not installed on this runner');
    const inv = inventoryAiAssets([
      { path: 'src/index.js', content: "const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');\nmodule.exports = McpServer;\n" },
      { path: 'models/w.onnx', content: Buffer.from('onnx-bytes') },
      { path: 'prompts/review.prompt', content: 'Review diff.' },
      { path: '.mcp.json', content: '{"mcpServers":{"gate":{"command":"node"}}}' },
    ]);
    const out = validateCycloneDxV16(buildExtendedAibom(inv, { projectName: 'cli-check' }), tmp, 'cli-check.cdx.json');
    assert.match(out, /valid/i);
  });
});
