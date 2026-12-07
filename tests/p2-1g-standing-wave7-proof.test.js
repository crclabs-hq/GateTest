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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p2-1g-'));
  try {
    fs.writeFileSync(path.join(dir, filename), content, 'utf8');
    const res = new TestResult('kubernetes');
    await new KubernetesModule().run(res, new GateTestConfig(dir));
    return (res.checks || []).filter((c) => !c.passed).map((c) => ruleIdentity(c));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1g Wave 7 — Kubernetes control pairs & FP fixes (Doctrine #3)', () => {
  // control-pair: k8s:image-tag
  it('k8s:image-tag stays quiet on Helm templates, envsubst vars, YAML anchors/aliases, HTTP URLs, and pinned tags/digests', async () => {
    const clean = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: safe-app',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: helm-chart',
      '          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"',
      '        - name: envsubst-app',
      '          image: ${APP_IMAGE}',
      '        - name: anchor-ref',
      '          image: &image',
      '        - name: alias-ref',
      '          image: *image',
      '        - name: ui-icon-config',
      '          image: "https://files.example.com/logo.webp"',
      '        - name: pinned-app',
      '          image: nginx:1.27.3',
    ].join('\n');
    const hits = await scanK8s('deploy.yaml', clean);
    assert.ok(!hits.includes('k8s:image-tag'), `unexpected k8s:image-tag hit: ${hits.join(', ')}`);
  });

  it('CONTROL: k8s:image-tag still fires on :latest and untagged container images', async () => {
    const bad = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: unpinned-app',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: web',
      '          image: nginx:latest',
      '        - name: cache',
      '          image: redis',
    ].join('\n');
    const hits = await scanK8s('deploy.yaml', bad);
    assert.equal(hits.filter((h) => h === 'k8s:image-tag').length, 2, 'both :latest and untagged images must fire');
  });

  it('CONTROL: k8s:image-tag still fires when inline comments contain template tokens ({{, $)', async () => {
    const bad = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: commented-unpinned',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: web',
      '          image: nginx:latest # TODO: templatize with {{ .Values.tag }}',
      '        - name: cache',
      '          image: redis # costs $0',
    ].join('\n');
    const hits = await scanK8s('commented-images.yaml', bad);
    assert.equal(hits.filter((h) => h === 'k8s:image-tag').length, 2, 'inline comments must not bypass k8s:image-tag');
  });

  it('CONTROL: commented-out block scalar (# config.yaml: |) does not black out subsequent findings', async () => {
    const bad = [
      '# config.yaml: |',
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: after-commented-scalar',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: app',
      '          image: nginx:latest',
      '          securityContext:',
      '            privileged: true',
    ].join('\n');
    const hits = await scanK8s('commented-scalar.yaml', bad);
    assert.ok(hits.includes('k8s:image-tag'), 'k8s:image-tag must fire after commented-out block scalar');
    assert.ok(hits.includes('k8s:privileged'), 'k8s:privileged must fire after commented-out block scalar');
  });

  // control-pair: k8s:privileged
  it('k8s:privileged stays quiet on privileged: false and embedded ConfigMap block scalars', async () => {
    const clean = [
      'apiVersion: v1',
      'kind: ConfigMap',
      'metadata:',
      '  name: docs-snippet',
      'data:',
      '  guide.yaml: |',
      '    securityContext:',
      '      privileged: true',
      '---',
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: unprivileged',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: app',
      '          image: alpine:3.20',
      '          securityContext:',
      '            privileged: false',
    ].join('\n');
    const hits = await scanK8s('safe.yaml', clean);
    assert.ok(!hits.includes('k8s:privileged'), `unexpected k8s:privileged hit: ${hits.join(', ')}`);
  });

  it('CONTROL: k8s:privileged still fires on real securityContext.privileged: true', async () => {
    const bad = [
      'apiVersion: apps/v1',
      'kind: DaemonSet',
      'metadata:',
      '  name: host-agent',
      'spec:',
      '  template:',
      '    spec:',
      '      containers:',
      '        - name: agent',
      '          image: busybox:1.36',
      '          securityContext:',
      '            privileged: true',
    ].join('\n');
    const hits = await scanK8s('priv.yaml', bad);
    assert.ok(hits.includes('k8s:privileged'), 'real privileged: true must still fire');
  });
});

describe('P2.1g Wave 7 — real-world OSS standing proof', () => {
  it('promotes k8s:image-tag and k8s:privileged with disjoint public K8s OSS repos', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus/verdicts/real-world-oss-2026-12-05-wave7.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/proofs/p2-1g-real-world-oss-2026-12-05.json'), 'utf8'));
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

    assert.ok(proofDoc.repositories.length >= 60, 'Wave 7 must span >=60 fresh public K8s OSS repos');
    for (const r of proofDoc.repositories) {
      const slug = norm(r.url || r.repo);
      assert.ok(!excluded.has(slug), `Wave 7 repo overlaps prior corpus: ${slug}`);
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

    for (const ruleId of ['k8s:image-tag', 'k8s:privileged']) {
      const entry = standing.rules.find((r) => r.ruleId === ruleId);
      assert.ok(entry, `${ruleId} must appear in rule-standing.json`);
      assert.equal(entry.standing, 'proven', `${ruleId} must reach proven standing`);
      assert.ok(entry.lowerBound >= 0.95, `${ruleId} lowerBound must be >= 0.95 (got ${entry.lowerBound})`);
    }
  });
});
