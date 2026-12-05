'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { IAC_PROVER_RULES, scanK8sManifest, scanDockerfile, scanIacDirectory } = require('../src/core/k8s-iac-prover');

const REPO_ROOT = path.resolve(__dirname, '..');
const PROVEN_K8S_LEDGER = {
  rules: Object.keys(IAC_PROVER_RULES).map((ruleId) => ({ ruleId, tp: 200, fp: 0, controlPairs: 1 })),
};

describe('IAC_PROVER_RULES catalog', () => {
  it('exposes all 6 deterministic rules with CWE, CIS, severity, and standing metadata', () => {
    const expected = [
      'iac-k8s-privileged-container',
      'iac-k8s-host-namespace-or-socket',
      'iac-k8s-dangerous-capabilities',
      'iac-k8s-run-as-root',
      'iac-k8s-plaintext-secret-env',
      'iac-dockerfile-insecure-supply-chain',
    ];
    assert.deepEqual(Object.keys(IAC_PROVER_RULES), expected);
    for (const id of expected) {
      const rule = IAC_PROVER_RULES[id];
      assert.equal(rule.id, id);
      assert.match(rule.cwe, /^CWE-\d+$/);
      assert.match(rule.cis, /^CIS-(?:K8S|DOCKER)-/);
      assert.ok(rule.severity === 'error' || rule.severity === 'warning');
      assert.ok(rule.standing === 'BLOCKED' || rule.standing === 'ADVISORY');
    }
  });
});

describe('Rule 1: iac-k8s-privileged-container (control pair)', () => {
  it('flags privileged: true in K8s workloads and Compose with exact line numbers', () => {
    const yaml = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: worker
spec:
  template:
    spec:
      securityContext:
        runAsNonRoot: true
      containers:
        - name: app
          image: node:22-alpine
          securityContext:
            privileged: true # bad`;
    const res = scanK8sManifest(yaml, 'deploy.yaml');
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(res.isK8sOrCompose, true);
    const proven = scanK8sManifest(yaml, 'deploy.yaml', { ledger: PROVEN_K8S_LEDGER });
    assert.equal(proven.verdict, 'BLOCKED');
    const hits = res.findings.filter((f) => f.rule === 'iac-k8s-privileged-container');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 14);
    assert.equal(hits[0].cwe, 'CWE-250');

    const compose = `services:
  runner:
    image: alpine:3.20
    privileged: true`;
    const cRes = scanK8sManifest(compose, 'compose.yml');
    assert.equal(cRes.verdict, 'ADVISORY');
    assert.equal(scanK8sManifest(compose, 'compose.yml', { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    assert.deepEqual(cRes.findings.map((f) => [f.rule, f.line]), [['iac-k8s-privileged-container', 4]]);
  });

  it('negative control: ignores privileged: false and commented-out privileged: true', () => {
    const yaml = `apiVersion: v1
kind: Pod
metadata:
  name: safe-pod
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
  containers:
    - name: app
      image: node:22-alpine
      securityContext:
        # privileged: true
        privileged: false`;
    const res = scanK8sManifest(yaml, 'safe-pod.yaml');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 2: iac-k8s-host-namespace-or-socket (control pair)', () => {
  it('flags hostNetwork/hostPID/hostIPC and docker.sock or root mounts', () => {
    const yaml = `apiVersion: apps/v1
kind: DaemonSet
metadata:
  name: agent
spec:
  template:
    spec:
      hostNetwork: true
      hostPID: true
      hostIPC: true
      securityContext:
        runAsNonRoot: true
      volumes:
        - name: dockersock
          hostPath:
            path: /var/run/docker.sock
        - name: hostroot
          hostPath:
            path: /
      containers:
        - name: c
          image: busybox:1.36`;
    const res = scanK8sManifest(yaml, 'ds.yaml');
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(scanK8sManifest(yaml, 'ds.yaml', { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    const hits = res.findings.filter((f) => f.rule === 'iac-k8s-host-namespace-or-socket');
    assert.deepEqual(hits.map((h) => h.line), [8, 9, 10, 16, 19]);

    const compose = `services:
  ops:
    image: alpine:3.20
    network_mode: host
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - type: bind
        source: /
        target: /host`;
    const cRes = scanK8sManifest(compose, 'compose.yml');
    const cHits = cRes.findings.filter((f) => f.rule === 'iac-k8s-host-namespace-or-socket');
    assert.deepEqual(cHits.map((h) => h.line), [4, 6, 8]);
  });

  it('negative control: allows hostNetwork: false and non-root data volume /data/evidence', () => {
    const yaml = `apiVersion: v1
kind: Pod
metadata:
  name: collector
spec:
  hostNetwork: false
  hostPID: false
  hostIPC: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
  volumes:
    - name: evidence
      hostPath:
        path: /data/evidence
  containers:
    - name: app
      image: node:22-alpine`;
    const res = scanK8sManifest(yaml, 'safe-vol.yaml');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 3: iac-k8s-dangerous-capabilities (control pair)', () => {
  it('flags SYS_ADMIN, NET_ADMIN, ALL, SYS_PTRACE, DAC_OVERRIDE in K8s and Compose', () => {
    const yaml = `apiVersion: batch/v1
kind: Job
metadata:
  name: cap-job
spec:
  template:
    spec:
      securityContext:
        runAsNonRoot: true
      containers:
        - name: job
          image: alpine:3.20
          securityContext:
            capabilities:
              add:
                - SYS_ADMIN
                - NET_ADMIN
                - ALL
                - CAP_SYS_PTRACE
                - DAC_OVERRIDE`;
    const res = scanK8sManifest(yaml, 'job.yaml');
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(scanK8sManifest(yaml, 'job.yaml', { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    assert.deepEqual(res.findings.filter((f) => f.rule === 'iac-k8s-dangerous-capabilities').map((h) => h.line), [16, 17, 18, 19, 20]);

    const compose = `services:
  net:
    image: alpine:3.20
    cap_add: [NET_ADMIN, SYS_PTRACE]`;
    const cRes = scanK8sManifest(compose, 'compose.yml');
    assert.equal(cRes.findings.filter((f) => f.rule === 'iac-k8s-dangerous-capabilities').length, 2);
  });

  it('negative control: allows dropping ALL and adding only NET_BIND_SERVICE', () => {
    const yaml = `apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: proxy
spec:
  template:
    spec:
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
      containers:
        - name: proxy
          image: nginx:1.27-alpine
          securityContext:
            capabilities:
              drop: [ALL]
              add: [NET_BIND_SERVICE]`;
    const res = scanK8sManifest(yaml, 'proxy.yaml');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 4: iac-k8s-run-as-root (control pair)', () => {
  it('blocks explicit runAsUser: 0 and emits ADVISORY when runAsNonRoot: true is missing', () => {
    const yaml = `apiVersion: batch/v1
kind: CronJob
metadata:
  name: nightly
spec:
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: root-task
              image: alpine:3.20
              securityContext:
                runAsUser: 0
            - name: unspecified-task
              image: alpine:3.20`;
    const advRes = scanK8sManifest(yaml, 'cron.yaml');
    assert.equal(advRes.verdict, 'ADVISORY');
    assert.equal(advRes.findings.filter((f) => f.standing === 'BLOCKED').length, 0);
    const res = scanK8sManifest(yaml, 'cron.yaml', { ledger: PROVEN_K8S_LEDGER });
    assert.equal(res.verdict, 'BLOCKED');
    const blocked = res.findings.filter((f) => f.rule === 'iac-k8s-run-as-root' && f.standing === 'BLOCKED');
    const advisory = res.findings.filter((f) => f.rule === 'iac-k8s-run-as-root' && f.standing === 'ADVISORY');
    assert.deepEqual(blocked.map((f) => f.line), [14]);
    assert.deepEqual(advisory.map((f) => [f.line, f.severity]), [[15, 'warning']]);
  });

  it('negative control: passes with runAsNonRoot: true and runAsUser: 10001', () => {
    const yaml = `apiVersion: v1
kind: Pod
metadata:
  name: nonroot
spec:
  containers:
    - name: app
      image: node:22-alpine
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001`;
    const res = scanK8sManifest(yaml, 'nonroot.yaml');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 5: iac-k8s-plaintext-secret-env (control pair)', () => {
  it('flags plaintext secret literals and ignores valueFrom, placeholders, and interpolations', () => {
    const yaml = `apiVersion: v1
kind: Pod
metadata:
  name: api
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
  containers:
    - name: api
      image: node:22-alpine
      env:
        - name: JWT_SECRET
          value: "prod-signing-secret-987654"
        - name: STRIPE_API_KEY
          value: "live_real_key_abcdef123456"
        - name: DB_PASSWORD
          valueFrom:
            secretKeyRef:
              name: db-creds
              key: password
        - name: SERVICE_TOKEN
          valueFrom: { secretKeyRef: { name: svc, key: tok } }
        - name: INTERP_TOKEN
          value: "\${RUNTIME_TOKEN}"
        - name: SUB_SECRET
          value: "$(VAULT_SECRET)"
        - name: DOC_PASSWORD
          value: "changeme"
        - name: EXAMPLE_API_KEY
          value: "example_key"
        - name: EMPTY_PRIVATE_KEY
          value: ""`;
    const res = scanK8sManifest(yaml, 'api.yaml');
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(scanK8sManifest(yaml, 'api.yaml', { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    const hits = res.findings.filter((f) => f.rule === 'iac-k8s-plaintext-secret-env');
    assert.deepEqual(hits.map((h) => [h.line, h.cwe]), [[14, 'CWE-798'], [16, 'CWE-798']]);
  });

  it('negative control: passes when secret env vars use valueFrom.secretKeyRef', () => {
    const yaml = `apiVersion: v1
kind: Pod
metadata:
  name: safe-api
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
  containers:
    - name: api
      image: node:22-alpine
      env:
        - name: SIGNING_PRIVATE_KEY
          valueFrom:
            secretKeyRef:
              name: keys
              key: signing`;
    const res = scanK8sManifest(yaml, 'safe-api.yaml');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 6: iac-dockerfile-insecure-supply-chain (control pair)', () => {
  it('flags :latest, untagged FROM, curl/wget pipe-to-shell, and missing/root USER', () => {
    const df1 = `# Builder stage
FROM node:22-alpine AS builder
RUN curl -fsSL https://example.invalid/setup.sh \\
  | bash
FROM node:latest
COPY --from=builder /app /app
CMD ["node", "index.js"]`;
    const res1 = scanDockerfile(df1, 'Dockerfile');
    assert.equal(res1.verdict, 'ADVISORY');
    assert.equal(scanDockerfile(df1, 'Dockerfile', { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    assert.equal(res1.stages, 2);
    assert.deepEqual(res1.findings.map((f) => f.line), [3, 5, 5]);

    const df2 = `FROM alpine
RUN wget -qO- https://example.invalid/install.sh | sh
USER root`;
    const res2 = scanDockerfile(df2, 'Dockerfile.bad');
    assert.equal(res2.verdict, 'ADVISORY');
    assert.equal(scanDockerfile(df2, 'Dockerfile.bad', { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    assert.deepEqual(res2.findings.map((f) => f.line), [2, 1, 3]);
  });

  it('negative control: passes pinned digest/tag, no curl|sh, non-root USER, and FROM scratch', () => {
    const dfPinned = `FROM node:22-alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef AS runtime
# RUN curl -fsSL https://example.invalid/ignored.sh | sh
WORKDIR /app
USER nonroot
CMD ["node", "server.js"]`;
    assert.equal(scanDockerfile(dfPinned, 'Dockerfile.pinned').verdict, 'PASSED');

    const dfScratch = `FROM golang:1.23-alpine AS build
RUN go build -o /out/app .
FROM scratch
COPY --from=build /out/app /app
ENTRYPOINT ["/app"]`;
    assert.equal(scanDockerfile(dfScratch, 'Dockerfile.scratch').verdict, 'PASSED');
  });
});

describe('Multi-document YAML, directory scanner, appliance self-check, and 1 MB stress', () => {
  it('handles multi-document YAML (---) with accurate line numbers across documents', () => {
    const multi = `apiVersion: v1
kind: ConfigMap
metadata:
  name: cfg
data:
  mode: strict
---
apiVersion: v1
kind: Pod
metadata:
  name: second-doc
spec:
  securityContext:
    runAsNonRoot: true
  containers:
    - name: bad
      image: alpine:3.20
      securityContext:
        privileged: true`;
    const res = scanK8sManifest(multi, 'multi.yaml');
    assert.equal(res.documents, 2);
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(scanK8sManifest(multi, 'multi.yaml', { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    assert.deepEqual(res.findings.map((f) => f.line), [19]);
  });

  it('scanIacDirectory walks IaC files, skips WALK_EXCLUDES, rejects symlinks, and reports NOT CHECKED on empty', (t) => {
    const dir = makeTempDir('gt-iac-dir-');
    const outside = makeTempDir('gt-iac-out-');
    t.after(() => { removeTempDir(dir); removeTempDir(outside); });

    const emptyRes = scanIacDirectory(dir);
    assert.equal(emptyRes.verdict, 'NOT CHECKED');
    assert.ok(typeof emptyRes.reason === 'string' && emptyRes.reason.length > 0);
    assert.equal(scanIacDirectory(path.join(dir, 'missing')).verdict, 'NOT CHECKED');

    // Non-K8s YAML (e.g. codecov.yml, GitHub Actions) must NOT fake PASSED on 0 IaC files
    fs.writeFileSync(path.join(dir, 'codecov.yml'), 'coverage:\n  status:\n    project: true\n');
    const nonK8sRes = scanIacDirectory(dir);
    assert.equal(nonK8sRes.verdict, 'NOT CHECKED');
    assert.equal(nonK8sRes.filesScanned, 0);
    assert.ok(nonK8sRes.reason && nonK8sRes.reason.length > 0);

    fs.mkdirSync(path.join(dir, 'k8s'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'k8s', 'pod.yaml'), 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: p\nspec:\n  securityContext:\n    runAsNonRoot: true\n  containers:\n    - name: a\n      securityContext:\n        privileged: true\n');
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'ignored.yaml'), 'services:\n  x:\n    privileged: true\n');
    fs.writeFileSync(path.join(outside, 'secret.yaml'), 'services:\n  leak:\n    privileged: true\n');
    fs.symlinkSync(path.join(outside, 'secret.yaml'), path.join(dir, 'linked.yaml'));

    const res = scanIacDirectory(dir);
    assert.equal(res.filesScanned, 1);
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(scanIacDirectory(dir, { ledger: PROVEN_K8S_LEDGER }).verdict, 'BLOCKED');
    assert.deepEqual(res.findings.map((f) => f.file), ['k8s/pod.yaml']);
    assert.ok(res.skipped.some((s) => s.path === 'linked.yaml' && s.reason === 'symlink-rejected'));
  });

  it('real self-check: GateTest sovereign appliance Dockerfile and docker-compose produce 0 BLOCKED findings', () => {
    const dfRes = scanDockerfile(fs.readFileSync(path.join(REPO_ROOT, 'infra/appliance/Dockerfile'), 'utf8'), 'infra/appliance/Dockerfile');
    const composeRes = scanK8sManifest(fs.readFileSync(path.join(REPO_ROOT, 'infra/appliance/docker-compose.sovereign.yml'), 'utf8'), 'infra/appliance/docker-compose.sovereign.yml');
    const dirRes = scanIacDirectory(path.join(REPO_ROOT, 'infra/appliance'));

    assert.equal(dfRes.findings.filter((f) => f.standing === 'BLOCKED').length, 0);
    assert.equal(composeRes.findings.filter((f) => f.standing === 'BLOCKED').length, 0);
    assert.equal(dirRes.summary.blocked, 0);
    assert.equal(dirRes.filesScanned, 2);
  });

  it('linear-time stress test: scans 1 MB YAML and 1 MB Dockerfile in under 500 ms each', () => {
    const block = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: pad\ndata:\n  note: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"\n---\n';
    const bigYaml = block.repeat(Math.ceil((1024 * 1024) / block.length)) + 'services:\n  end:\n    privileged: true\n';
    assert.ok(Buffer.byteLength(bigYaml, 'utf8') >= 1024 * 1024);
    const t0 = performance.now();
    const yRes = scanK8sManifest(bigYaml, 'stress.yaml');
    const yMs = performance.now() - t0;
    assert.equal(yRes.verdict, 'ADVISORY');
    assert.equal(yRes.findings.length, 1);
    assert.ok(yMs < 500, `1 MB YAML took ${yMs.toFixed(1)} ms (budget 500 ms)`);

    const dfLine = '# padding comment line for 1MB linear-time Dockerfile stress test 0123456789\n';
    const bigDf = 'FROM node:22-alpine\n' + dfLine.repeat(Math.ceil((1024 * 1024) / dfLine.length)) + 'USER 10001\n';
    assert.ok(Buffer.byteLength(bigDf, 'utf8') >= 1024 * 1024);
    const t1 = performance.now();
    const dRes = scanDockerfile(bigDf, 'Dockerfile.stress');
    const dMs = performance.now() - t1;
    assert.equal(dRes.verdict, 'PASSED');
    assert.ok(dMs < 500, `1 MB Dockerfile took ${dMs.toFixed(1)} ms (budget 500 ms)`);
  });
});
