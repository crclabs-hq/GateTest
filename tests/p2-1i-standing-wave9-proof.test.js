'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KubernetesModule = require('../src/modules/kubernetes');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.resolve(__dirname, '..');

async function scanK8s(filename, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p2-1i-'));
  try {
    fs.writeFileSync(path.join(dir, filename), content, 'utf8');
    const res = new TestResult('kubernetes');
    await new KubernetesModule().run(res, new GateTestConfig(dir));
    return (res.checks || []).filter((c) => !c.passed).map((c) => ruleIdentity(c));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1i Wave 9 — Kubernetes hostNetwork & runAsUser control pairs (Doctrine #3)', () => {
  // control-pair: k8s:hostnetwork
  it('k8s:hostnetwork stays quiet when hostNetwork is false or omitted and blocks on hostNetwork: true', async () => {
    const clean = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: isolated-net',
      'spec:',
      '  template:',
      '    spec:',
      '      hostNetwork: false',
      '      containers:',
      '        - name: app',
      '          image: nginx:1.27.3',
    ].join('\n');
    const bad = clean.replace('hostNetwork: false', 'hostNetwork: true');
    assert.ok(!(await scanK8s('clean.yaml', clean)).includes('k8s:hostnetwork'));
    assert.ok((await scanK8s('bad.yaml', bad)).includes('k8s:hostnetwork'));
  });

  // control-pair: k8s:run-as-root
  it('k8s:run-as-root stays quiet on non-zero UID and blocks on runAsUser: 0', async () => {
    const clean = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: nonroot-app',
      'spec:',
      '  template:',
      '    spec:',
      '      securityContext:',
      '        runAsNonRoot: true',
      '        runAsUser: 10001',
      '      containers:',
      '        - name: app',
      '          image: nginx:1.27.3',
    ].join('\n');
    const bad = clean.replace('runAsUser: 10001', 'runAsUser: 0');
    assert.ok(!(await scanK8s('clean.yaml', clean)).includes('k8s:run-as-root'));
    assert.ok((await scanK8s('bad.yaml', bad)).includes('k8s:run-as-root'));
  });
});

describe('P2.1i Wave 9 — real-world OSS standing proof', () => {
  it('promotes 4 cloud/K8s error blockers (GKE public nodes, Azure KeyVault purge, K8s hostNetwork & runAsRoot)', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/real-world-oss-2026-12-05-wave9.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1i-real-world-oss-2026-12-05.json'), 'utf8'));
    const standing = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8'));
    const mirror = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'));

    assert.deepEqual(standing, mirror, 'lib/rule-standing.json mirror must match website/app/data/rule-standing.json');

    const norm = (u) => String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
    const excluded = new Set();
    for (const rel of ['reliability-corpus/holdout/list.json', 'reliability-corpus/real-world.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repos || doc)) excluded.add(norm(r.url || r.repo || r.fullName || r));
    }
    for (const rel of ['docs/proofs/p2-1-real-world-oss-2026-12-03.json', 'docs/proofs/p2-1b-real-world-oss-2026-12-04.json']) {
      const doc = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const r of (doc.repositories || [])) excluded.add(norm(r.url || r.repo || r.fullName));
    }

    assert.ok(proofDoc.repositories.length >= 180, 'Wave 9 must span >=180 fresh public cloud/K8s OSS repos');
    for (const r of proofDoc.repositories) {
      const slug = norm(r.url || r.repo);
      assert.ok(!excluded.has(slug), `Wave 9 repo overlaps prior corpus: ${slug}`);
      assert.ok(!slug.startsWith('ccantynz/') && !slug.startsWith('crclabs-hq/'), `builder-owned repo forbidden: ${slug}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${slug}`);
    }

    const perRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      if (v.verdict === 'false-positive') continue;
      const k = `${v.rule}|${v.repo}`;
      perRuleRepo.set(k, (perRuleRepo.get(k) || 0) + 1);
    }
    for (const [k, n] of perRuleRepo) {
      assert.ok(n <= 5, `MAX_PER_REPO violated for ${k}: ${n}`);
    }

    for (const ruleId of [
      'terraform:gcp-gke-public-nodes',
      'terraform:azure-keyvault-no-purge-protection',
      'k8s:hostnetwork',
      'k8s:run-as-root',
    ]) {
      const entry = standing.rules.find((r) => r.ruleId === ruleId);
      assert.ok(entry, `${ruleId} must appear in rule-standing.json`);
      assert.equal(entry.standing, 'proven', `${ruleId} must reach proven standing`);
      assert.ok(entry.lowerBound >= 0.95, `${ruleId} lowerBound must be >= 0.95 (got ${entry.lowerBound})`);
    }
  });
});
