'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const standing = require('../src/core/rule-standing');
const { hasBlockingStanding } = require('../src/core/rule-standing-gate');
const { ruleIdentity } = require('../src/core/rule-identity');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const KubernetesModule = require('../src/modules/kubernetes');
const TlsSecurityModule = require('../src/modules/tls-security');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1m-real-world-oss-2026-12-05.json');
const VERDICT_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'real-world-oss-2026-12-05-wave13.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');

async function withTmp(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w13-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runMod(Mod, name, files) {
  return withTmp(files, async (dir) => {
    const res = new TestResult(name);
    await new Mod().run(res, new GateTestConfig(dir));
    return res.checks.filter((c) => !c.passed).map((c) => ({ id: ruleIdentity(c), severity: c.severity, line: c.line }));
  });
}

function normUrl(u) {
  return String(u || '').toLowerCase().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
}

describe('P2.1m Wave 13 — Kubernetes container-escape & Node TLS env-bypass control pairs (Doctrine #3)', () => {
  // control-pair: k8s:privilege-escalation
  it('k8s:privilege-escalation blocks allowPrivilegeEscalation: true and stays quiet on false', async () => {
    const bad = await runMod(KubernetesModule, 'kubernetes', {
      'deploy.yaml': 'apiVersion: apps/v1\nkind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: nginx:1.27\n          securityContext:\n            allowPrivilegeEscalation: true\n',
    });
    assert.ok(bad.some((h) => h.id === 'k8s:privilege-escalation' && h.severity === 'error'));

    const good = await runMod(KubernetesModule, 'kubernetes', {
      'deploy.yaml': 'apiVersion: apps/v1\nkind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: nginx:1.27\n          securityContext:\n            allowPrivilegeEscalation: false\n',
    });
    assert.equal(good.some((h) => h.id === 'k8s:privilege-escalation'), false);
  });

  // control-pair: k8s:hostpid
  it('k8s:hostpid blocks hostPID: true and stays quiet on hostPID: false', async () => {
    const bad = await runMod(KubernetesModule, 'kubernetes', {
      'pod.yaml': 'apiVersion: v1\nkind: Pod\nspec:\n  hostPID: true\n  containers:\n    - name: app\n      image: nginx:1.27\n',
    });
    assert.ok(bad.some((h) => h.id === 'k8s:hostpid' && h.severity === 'error'));

    const good = await runMod(KubernetesModule, 'kubernetes', {
      'pod.yaml': 'apiVersion: v1\nkind: Pod\nspec:\n  hostPID: false\n  containers:\n    - name: app\n      image: nginx:1.27\n',
    });
    assert.equal(good.some((h) => h.id === 'k8s:hostpid'), false);
  });

  // control-pair: k8s:dangerous-host-mount
  it('k8s:dangerous-host-mount blocks /var/run/docker.sock hostPath and stays quiet on /var/log/app', async () => {
    const bad = await runMod(KubernetesModule, 'kubernetes', {
      'ds.yaml': 'apiVersion: apps/v1\nkind: DaemonSet\nspec:\n  template:\n    spec:\n      volumes:\n        - name: dockersock\n          hostPath:\n            path: /var/run/docker.sock\n',
    });
    assert.ok(bad.some((h) => h.id === 'k8s:dangerous-host-mount' && h.severity === 'error'));

    const good = await runMod(KubernetesModule, 'kubernetes', {
      'ds.yaml': 'apiVersion: apps/v1\nkind: DaemonSet\nspec:\n  template:\n    spec:\n      volumes:\n        - name: logs\n          hostPath:\n            path: /var/log/app\n',
    });
    assert.equal(good.some((h) => h.id === 'k8s:dangerous-host-mount'), false);
  });

  // control-pair: tls-security:js-env-bypass
  it('tls-security:js-env-bypass blocks NODE_TLS_REJECT_UNAUTHORIZED = "0" and stays quiet on "1"', async () => {
    const bad = await runMod(TlsSecurityModule, 'tlsSecurity', {
      'client.js': "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';\n",
    });
    assert.ok(bad.some((h) => h.id === 'tls-security:js-env-bypass' && h.severity === 'error'));

    const good = await runMod(TlsSecurityModule, 'tlsSecurity', {
      'client.js': "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '1';\n",
    });
    assert.equal(good.some((h) => h.id === 'tls-security:js-env-bypass'), false);
  });
});

describe('P2.1m Wave 13 — real-world OSS standing proof', () => {
  it('promotes 4 K8s container-escape & Node TLS env-bypass error blockers with zero holdout overlap', () => {
    const ledger = JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
    const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const verdict = JSON.parse(fs.readFileSync(VERDICT_PATH, 'utf8'));
    const holdoutDoc = JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8'));
    const holdoutSet = new Set((holdoutDoc.repos || holdoutDoc).map((r) => normUrl(r.url || r.repo || r)));

    for (const r of proof.repositories) {
      assert.equal(holdoutSet.has(normUrl(r.url)), false, `holdout overlap: ${r.url}`);
      assert.match(r.sha, /^[0-9a-f]{40}$/, `pinned 40-hex SHA required for ${r.slug}`);
    }
    assert.equal(proof.findings.length, verdict.verdicts.length);
    for (let i = 0; i < proof.findings.length; i += 1) {
      assert.equal(proof.findings[i].fingerprint, verdict.verdicts[i].fingerprint);
      assert.equal(proof.findings[i].rule, verdict.verdicts[i].rule);
    }

    for (const ruleId of ['k8s:privilege-escalation', 'k8s:hostpid', 'k8s:dangerous-host-mount', 'tls-security:js-env-bypass']) {
      const row = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(row, `${ruleId} must appear in rule-standing.json`);
      assert.equal(row.standing, 'proven', `${ruleId} must earn proven standing`);
      assert.equal(row.controlPair, true, `${ruleId} must have a control pair`);
      assert.ok(row.lowerBound >= standing.PROVEN_BOUND, `${ruleId} lowerBound=${row.lowerBound}`);
      assert.ok(row.distinctRepos >= standing.minDistinctRepos(row.tp), `${ruleId} distinctRepos=${row.distinctRepos}`);
      assert.equal(hasBlockingStanding(ruleId, row.module, { ledger }), true);
    }
  });
});
