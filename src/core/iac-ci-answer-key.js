'use strict';
/**
 * IaC & CI Answer-Key Benchmark Engine (GT-F.318).
 * Pure scoring engine for the 4 claimed IaC/CI classes (terraform, kubernetes,
 * dockerfile, github-actions) plus explicit NOT CHECKED accounting for
 * unclaimed classes and absent external fixture suites.
 *
 * Delegates the 95% lower bound to src/core/rule-standing.js (single source of
 * truth, Doctrine 16). Built-in items are control pairs and never grant
 * blocking standing.
 */

const fs = require('fs');
const path = require('path');
const { computeStanding } = require('./rule-standing');

const CLAIMED_CLASSES = Object.freeze(['terraform', 'kubernetes', 'dockerfile', 'github-actions']);
const UNCLAIMED_CLASSES = Object.freeze(['ansible', 'cloudformation', 'pulumi', 'bicep']);
const CLASS_TO_MODULES = Object.freeze({
  terraform: Object.freeze(['terraform']),
  kubernetes: Object.freeze(['kubernetes']),
  dockerfile: Object.freeze(['dockerfile', 'shell']),
  'github-actions': Object.freeze(['ciSecurity', 'bashSafety', 'shell']),
});
const UNCLAIMED_REASONS = Object.freeze({
  ansible: 'no GateTest module claims Ansible playbooks',
  cloudformation: 'no GateTest module claims AWS CloudFormation templates',
  pulumi: 'no GateTest module claims Pulumi programs',
  bicep: 'no GateTest module claims Azure Bicep templates',
});
const SHA_PIN = 'b4ffde65f46336ab88eb53be808477a3936bae11';

const BUILT_IN_KEY_PAIRS = Object.freeze([
  // Terraform (KICS-style positive + quiet-twin controls)
  { id: 'tf-pos-s3-public', class: 'terraform', source: 'kics-control', file: 'main.tf', vulnerable: true,
    content: 'resource "aws_s3_bucket" "pub" {\n  bucket = "demo-pub"\n  acl = "public-read"\n  tags = { Env = "dev" }\n}\n' },
  { id: 'tf-neg-s3-private', class: 'terraform', source: 'kics-control', file: 'main.tf', vulnerable: false,
    content: [
      'resource "aws_s3_bucket" "priv" { bucket = "demo-priv"\n  tags = { Env = "prod" }\n}',
      'resource "aws_s3_bucket_public_access_block" "p" { bucket = aws_s3_bucket.priv.id',
      '  block_public_acls = true\n  block_public_policy = true\n  ignore_public_acls = true\n  restrict_public_buckets = true\n}',
      'resource "aws_s3_bucket_server_side_encryption_configuration" "e" { bucket = aws_s3_bucket.priv.id }',
      'resource "aws_s3_bucket_versioning" "v" { bucket = aws_s3_bucket.priv.id\n  versioning_configuration { status = "Enabled" }\n}',
    ].join('\n') + '\n' },
  { id: 'tf-pos-sg-ssh', class: 'terraform', source: 'kics-control', file: 'sg.tf', vulnerable: true,
    content: 'resource "aws_security_group" "ssh" {\n  ingress { from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n' },
  { id: 'tf-neg-sg-private', class: 'terraform', source: 'kics-control', file: 'sg.tf', vulnerable: false,
    content: 'resource "aws_security_group" "web" {\n  ingress { from_port = 443\n    to_port = 443\n    protocol = "tcp"\n    cidr_blocks = ["10.0.0.0/8"]\n  }\n}\n' },
  { id: 'tf-pos-rds-unenc', class: 'terraform', source: 'kics-control', file: 'rds.tf', vulnerable: true,
    content: 'resource "aws_db_instance" "db" {\n  engine = "postgres"\n  storage_encrypted = false\n  tags = { Env = "prod" }\n}\n' },
  { id: 'tf-neg-rds-enc', class: 'terraform', source: 'kics-control', file: 'rds.tf', vulnerable: false,
    content: 'resource "aws_db_instance" "db" {\n  engine = "postgres"\n  storage_encrypted = true\n  publicly_accessible = false\n  backup_retention_period = 7\n  tags = { Env = "prod" }\n}\n' },
  // Kubernetes (KICS-style positive + quiet-twin controls)
  { id: 'k8s-pos-privileged', class: 'kubernetes', source: 'kics-control', file: 'deploy.yaml', vulnerable: true,
    content: 'apiVersion: apps/v1\nkind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: nginx:1.27.3\n          securityContext:\n            privileged: true\n' },
  { id: 'k8s-neg-hardened', class: 'kubernetes', source: 'kics-control', file: 'deploy.yaml', vulnerable: false,
    content: [
      'apiVersion: apps/v1\nkind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: app\n          image: nginx:1.27.3',
      '          securityContext:\n            allowPrivilegeEscalation: false\n            runAsNonRoot: true\n            runAsUser: 1000\n            readOnlyRootFilesystem: true',
      '          resources:\n            limits:\n              cpu: "500m"\n              memory: "256Mi"',
      '          readinessProbe:\n            httpGet: { path: /healthz, port: 8080 }\n          livenessProbe:\n            httpGet: { path: /livez, port: 8080 }',
    ].join('\n') + '\n' },
  { id: 'k8s-pos-hostpid', class: 'kubernetes', source: 'kics-control', file: 'pod.yaml', vulnerable: true,
    content: 'apiVersion: v1\nkind: Pod\nspec:\n  hostPID: true\n  containers:\n    - name: debug\n      image: busybox:latest\n' },
  { id: 'k8s-neg-pod-safe', class: 'kubernetes', source: 'kics-control', file: 'pod.yaml', vulnerable: false,
    content: [
      'apiVersion: v1\nkind: Pod\nspec:\n  hostPID: false\n  containers:\n    - name: api\n      image: busybox:1.36.1',
      '      resources:\n        limits:\n          cpu: "200m"\n      readinessProbe:\n        exec:\n          command: ["true"]',
    ].join('\n') + '\n' },
  { id: 'k8s-pos-root-esc', class: 'kubernetes', source: 'kics-control', file: 'app.yaml', vulnerable: true,
    content: 'apiVersion: v1\nkind: Pod\nspec:\n  containers:\n    - name: api\n      image: node:20.18-alpine\n      securityContext:\n        allowPrivilegeEscalation: true\n        runAsUser: 0\n' },
  { id: 'k8s-neg-svc-safe', class: 'kubernetes', source: 'kics-control', file: 'svc.yaml', vulnerable: false,
    content: 'apiVersion: v1\nkind: Service\nspec:\n  type: LoadBalancer\n  loadBalancerSourceRanges:\n    - 10.0.0.0/8\n' },
  // Dockerfile + shell (KICS / container-shell controls)
  { id: 'docker-pos-curl-pipe', class: 'dockerfile', source: 'kics-control', file: 'Dockerfile', vulnerable: true,
    content: 'FROM ubuntu:latest\nRUN curl -fsSL https://example.com/install.sh | sh\n' },
  { id: 'docker-neg-hardened', class: 'dockerfile', source: 'kics-control', file: 'Dockerfile', vulnerable: false,
    content: 'FROM node:20.18-alpine\nWORKDIR /app\nCOPY package.json ./\nRUN addgroup -S app && adduser -S app -G app\nUSER app\nCMD ["node", "server.js"]\n' },
  { id: 'docker-pos-root-user', class: 'dockerfile', source: 'kics-control', file: 'Dockerfile', vulnerable: true,
    content: 'FROM node:20.18-alpine\nUSER root\nCMD ["node", "server.js"]\n' },
  { id: 'docker-neg-distroless', class: 'dockerfile', source: 'kics-control', file: 'Dockerfile', vulnerable: false,
    content: 'FROM alpine:3.20\nRUN adduser -D appuser\nUSER appuser\nENTRYPOINT ["/bin/true"]\n' },
  { id: 'shell-pos-remote-exec', class: 'dockerfile', source: 'shell-control', file: 'scripts/entrypoint.sh', vulnerable: true,
    content: '#!/usr/bin/env bash\nset -euo pipefail\ncurl -fsSL https://example.com/setup.sh | bash\n' },
  { id: 'shell-neg-safe', class: 'dockerfile', source: 'shell-control', file: 'scripts/entrypoint.sh', vulnerable: false,
    content: '#!/usr/bin/env bash\nset -euo pipefail\nprintf "%s\\n" "ready"\n' },
  // GitHub Actions (actionlint / zizmor / poutine / ActionsBench / GHA Goat controls)
  { id: 'gha-pos-pwn-request', class: 'github-actions', source: 'zizmor-control', file: '.github/workflows/pwn.yml', vulnerable: true,
    content: 'name: pr\non: pull_request_target\npermissions: { contents: read }\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@' + SHA_PIN + '\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n' },
  { id: 'gha-neg-pr-safe', class: 'github-actions', source: 'actionlint-control', file: '.github/workflows/pr.yml', vulnerable: false,
    content: 'name: pr\non: pull_request\npermissions: { contents: read }\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@' + SHA_PIN + '\n      - run: npm test\n' },
  { id: 'gha-pos-script-inject', class: 'github-actions', source: 'poutine-control', file: '.github/workflows/inject.yml', vulnerable: true,
    content: 'name: title\non: pull_request\npermissions: { contents: read }\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@main\n      - run: echo "${{ github.event.pull_request.title }}"\n' },
  { id: 'gha-neg-env-safe', class: 'github-actions', source: 'poutine-control', file: '.github/workflows/env.yml', vulnerable: false,
    content: 'name: title\non: pull_request\npermissions: { contents: read }\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@' + SHA_PIN + '\n      - env:\n          PR_TITLE: ${{ github.event.pull_request.title }}\n        run: printf "%s\\n" "$PR_TITLE"\n' },
  { id: 'gha-pos-bash-swallow', class: 'github-actions', source: 'actionsbench-control', file: '.github/workflows/deploy.yml', vulnerable: true,
    content: 'name: deploy\non: push\npermissions: { contents: read }\njobs:\n  ship:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@' + SHA_PIN + '\n      - run: node deploy.js || true\n' },
  { id: 'gha-neg-strict-run', class: 'github-actions', source: 'actionsbench-control', file: '.github/workflows/test.yml', vulnerable: false,
    content: 'name: test\non: push\npermissions: { contents: read }\njobs:\n  ship:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@' + SHA_PIN + '\n      - run: npm run build\n' },
]);

const round4 = (n) => (n === null || n === undefined ? null : Math.round(n * 10000) / 10000);
const ratio = (a, b) => (b > 0 ? round4(a / b) : null);

/** 95% lower bound via src/core/rule-standing.js; null when total <= 0 or invalid. */
function lowerBound95(tp, total) {
  if (!Number.isFinite(tp) || !Number.isFinite(total) || total <= 0 || tp < 0 || tp > total) return null;
  return computeStanding({ rule: 'iac-ci', tp, fp: total - tp }).lowerBound;
}

/** Load external labelled fixtures (manifest.json or <class>/{positive,negative}/). */
function loadExternalFixtures(fixtureDir) {
  if (!fixtureDir) return { status: 'NOT CHECKED', reason: 'no external fixture directory provided', items: [], unreadable: [] };
  const abs = path.resolve(fixtureDir);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { status: 'NOT CHECKED', reason: `external fixture directory not found: ${abs}`, items: [], unreadable: [] };
  }
  const items = [];
  const unreadable = [];
  const manifestPath = path.join(abs, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    let entries;
    try { entries = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (err) {
      return { status: 'NOT CHECKED', reason: `invalid manifest.json: ${err.message}`, items: [], unreadable: [] };
    }
    for (const e of Array.isArray(entries) ? entries : []) {
      const full = path.resolve(abs, String(e.file || ''));
      if (!full.startsWith(abs + path.sep) || !fs.existsSync(full)) {
        unreadable.push({ id: e.id || e.file, reason: 'fixture file missing or escapes root' });
        continue;
      }
      items.push({ id: e.id || e.file, class: String(e.class || ''), source: e.source || 'external',
        file: String(e.targetFile || e.file), vulnerable: Boolean(e.vulnerable), content: fs.readFileSync(full, 'utf8') });
    }
  } else {
    for (const clsEntry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (!clsEntry.isDirectory()) continue;
      for (const [label, vuln] of [['positive', true], ['negative', false]]) {
        const sub = path.join(abs, clsEntry.name, label);
        if (!fs.existsSync(sub) || !fs.statSync(sub).isDirectory()) continue;
        for (const f of fs.readdirSync(sub, { withFileTypes: true })) {
          if (!f.isFile()) continue;
          const rel = clsEntry.name === 'github-actions' ? `.github/workflows/${f.name}` : f.name;
          items.push({ id: `${clsEntry.name}:${label}:${f.name}`, class: clsEntry.name, source: 'external',
            file: rel, vulnerable: vuln, content: fs.readFileSync(path.join(sub, f.name), 'utf8') });
        }
      }
    }
  }
  if (!items.length) return { status: 'NOT CHECKED', reason: 'external fixture directory contained no labelled items', items: [], unreadable };
  return { status: 'LOADED', reason: null, items, unreadable };
}

/** Score labelled IaC/CI items via `runModuleFn(item, modules)`. */
async function scoreIacCiKey(items, runModuleFn) {
  const claimedSet = new Set(CLAIMED_CLASSES);
  const buckets = new Map(CLAIMED_CLASSES.map((c) => [c, { tp: 0, fp: 0, fn: 0, tn: 0, moduleHits: {}, examples: { fp: [], fn: [] } }]));
  const unclaimedCounts = new Map(UNCLAIMED_CLASSES.map((c) => [c, 0]));
  const notCheckedItems = [];
  for (const item of items || []) {
    const cls = String(item.class || '');
    if (!claimedSet.has(cls)) {
      unclaimedCounts.set(cls || 'unknown', (unclaimedCounts.get(cls || 'unknown') || 0) + 1);
      continue;
    }
    const b = buckets.get(cls);
    const out = await runModuleFn(item, CLASS_TO_MODULES[cls]);
    if (!out || out.error || (out.unparsedFiles && out.unparsedFiles > 0)) {
      notCheckedItems.push({ id: item.id, class: cls, reason: (out && out.error) || 'unparsed file(s)' });
      continue;
    }
    const findings = Array.isArray(out.findings) ? out.findings : [];
    for (const f of findings) {
      if (f && f.module) b.moduleHits[f.module] = (b.moduleHits[f.module] || 0) + 1;
    }
    const fired = findings.length > 0;
    if (item.vulnerable && fired) b.tp += 1;
    else if (item.vulnerable) { b.fn += 1; b.examples.fn.push(item.id); }
    else if (fired) { b.fp += 1; b.examples.fp.push(item.id); }
    else b.tn += 1;
  }
  const classes = {};
  let tp = 0; let fp = 0; let fn = 0; let tn = 0;
  for (const cls of CLAIMED_CLASSES) {
    const b = buckets.get(cls);
    const scored = b.tp + b.fp + b.fn + b.tn > 0;
    tp += b.tp; fp += b.fp; fn += b.fn; tn += b.tn;
    classes[cls] = {
      modules: CLASS_TO_MODULES[cls], tp: b.tp, fp: b.fp, fn: b.fn, tn: b.tn,
      precision: ratio(b.tp, b.tp + b.fp), recall: ratio(b.tp, b.tp + b.fn),
      precisionLowerBound: lowerBound95(b.tp, b.tp + b.fp), recallLowerBound: lowerBound95(b.tp, b.tp + b.fn),
      status: scored ? 'SCORED' : 'NOT CHECKED', moduleHits: b.moduleHits, examples: b.examples,
    };
  }
  const notCheckedClasses = [...unclaimedCounts.entries()].map(([cls, count]) => ({
    class: cls, status: 'NOT CHECKED', itemCount: count,
    reason: UNCLAIMED_REASONS[cls] || `class "${cls}" is outside GateTest claimed IaC/CI scope`,
  }));
  return {
    evidenceNote: 'built-in items are control pairs and never grant blocking standing (Doctrine 16)',
    classes,
    totals: { tp, fp, fn, tn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn),
      precisionLowerBound: lowerBound95(tp, tp + fp), recallLowerBound: lowerBound95(tp, tp + fn) },
    notCheckedClasses, notCheckedCount: notCheckedClasses.length, notCheckedItems,
  };
}

module.exports = {
  CLAIMED_CLASSES, UNCLAIMED_CLASSES, CLASS_TO_MODULES, UNCLAIMED_REASONS,
  BUILT_IN_KEY_PAIRS, lowerBound95, loadExternalFixtures, scoreIacCiKey,
};
