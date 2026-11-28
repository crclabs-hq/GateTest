#!/usr/bin/env node
/**
 * Sovereign Polyglot & Compliance Prover Calibration Harness
 * (`scripts/calibrate-polyglot-provers.mjs`).
 *
 * Calibrates 10 deterministic Sovereign provers (Go, Rust, Java, C#, Terraform
 * HCL, K8s/Docker, SQL/RLS, Package Supply-Chain, Web Posture Auditor, Staging
 * Integrity Verifier) across >=80 distinct vulnerable and >=80 distinct hardened
 * negative controls per prover using the canonical `wilsonLowerBound` from
 * `src/core/rule-standing.js`. Strictly separated from human-judged verdicts in
 * `website/app/data/rule-standing.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const { wilsonLowerBound, MIN_JUDGED, PROVEN_BOUND, WARNING_BOUND } = require('../src/core/rule-standing.js');
const { analyzeGoSource } = require('../src/core/go-ast-prover.js');
const { scanRustSource } = require('../src/core/rust-ast-prover.js');
const { scanJavaSource } = require('../src/core/java-ast-prover.js');
const { scanCSharpSource } = require('../src/core/csharp-ast-prover.js');
const { scanTerraformSource } = require('../src/core/terraform-iac-prover.js');
const { scanK8sManifest, scanDockerfile } = require('../src/core/k8s-iac-prover.js');
const { scanSqlSource } = require('../src/core/sql-migration-prover.js');
const { scanPackageManifest, scanPackageLock } = require('../src/core/pkg-supply-chain-prover.js');
const { evaluateWebPosture } = require('../src/core/web-posture-auditor.js');
const { auditWpConfigHardening } = require('../src/core/staging-integrity-verifier.js');

export const DEFAULT_TRIALS = 80;
export const MAX_FP_RATE = 0.05;
export const HONESTY_NOTICE = 'Synthetic control-pair calibration is strictly separated from human-judged field verdicts in website/app/data/rule-standing.json.';

const SHA40_BASE = '0123456789abcdef0123456789abcdef0123';
const VALID_SRI_DIGEST = `sha512-${'A'.repeat(64)}==`;
const WP_KEYS = Object.freeze([
  'AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY',
  'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT',
]);

const round4 = (v) => (v === null || v === undefined ? null : Math.round(v * 10000) / 10000);
const sha40 = (i) => `${SHA40_BASE}${String(i % 10000).padStart(4, '0')}`;

function buildGoPair(i) {
  const v = i % 4;
  if (v === 0) return { file: `internal/repo_${i}.go`, pos: `package app\nfunc fetch${i}(db DB, r *Request) {\n\tid := r.FormValue("id")\n\tdb.Query("SELECT id FROM rec_${i} WHERE id = " + id)\n}\n`, neg: `package app\nfunc fetch${i}(db DB, r *Request) {\n\tid := r.FormValue("id")\n\tdb.Query("SELECT id FROM rec_${i} WHERE id = $1", id)\n}\n` };
  if (v === 1) return { file: `internal/runner_${i}.go`, pos: `package app\nimport "os/exec"\nfunc run${i}(r *Request) {\n\targ := r.URL.Query().Get("a")\n\texec.Command("sh", "-c", "probe_${i} " + arg)\n}\n`, neg: `package app\nimport "os/exec"\nfunc run${i}(r *Request) {\n\targ := r.URL.Query().Get("a")\n\texec.Command("probe_${i}", arg)\n}\n` };
  if (v === 2) return { file: `internal/tls_${i}.go`, pos: `package app\nimport "crypto/tls"\nfunc cfg${i}() *tls.Config { return &tls.Config{InsecureSkipVerify: true} }\n`, neg: `package app\nimport "crypto/tls"\nfunc cfg${i}() *tls.Config { return &tls.Config{InsecureSkipVerify: false, MinVersion: tls.VersionTLS13} }\n` };
  return { file: `internal/fs_${i}.go`, pos: `package app\nimport "os"\nfunc load${i}(r *Request) {\n\tp := r.FormValue("p")\n\tos.ReadFile(p)\n}\n`, neg: `package app\nimport ("os"; "strings")\nfunc load${i}(r *Request) {\n\tp := r.FormValue("p")\n\tif !strings.HasPrefix(p, "/srv/data_${i}/") { return }\n\tos.ReadFile(p)\n}\n` };
}

function buildRustPair(i) {
  const v = i % 4;
  if (v === 0) return { file: `src/cmd_${i}.rs`, pos: `fn invoke_${i}(arg: &str) { Command::new("sh").arg("-c").arg(arg); }\n`, neg: `fn invoke_${i}(arg: &str) { Command::new("worker_${i}").arg("--item").arg(arg); }\n` };
  if (v === 1) return { file: `src/repo_${i}.rs`, pos: `fn query_${i}(pool: &Pool, id: &str) {\n    let q = format!("SELECT id FROM tbl_${i} WHERE id = {}", id);\n    pool.query(&q);\n}\n`, neg: `fn query_${i}(pool: &Pool, id: &str) { pool.query("SELECT id FROM tbl_${i} WHERE id = $1", &[&id]); }\n` };
  if (v === 2) return { file: `src/tls_cert_${i}.rs`, pos: `fn client_${i}() { Client::builder().danger_accept_invalid_certs(true).build(); }\n`, neg: `fn client_${i}() { Client::builder().danger_accept_invalid_certs(false).build(); }\n` };
  return { file: `src/tls_host_${i}.rs`, pos: `fn host_${i}() { Client::builder().danger_accept_invalid_hostnames(true).build(); }\n`, neg: `fn host_${i}() { Client::builder().danger_accept_invalid_hostnames(false).build(); }\n` };
}

function buildJavaPair(i) {
  const v = i % 4;
  if (v === 0) return { file: `src/Repo${i}.java`, pos: `class Repo${i} { void load(Statement st, String id) throws Exception { st.executeQuery("SELECT id FROM tbl_${i} WHERE id = " + id); } }\n`, neg: `class Repo${i} { void load(Connection c, String id) throws Exception { PreparedStatement ps = c.prepareStatement("SELECT id FROM tbl_${i} WHERE id = ?"); ps.setString(1, id); ps.executeQuery(); } }\n` };
  if (v === 1) return { file: `src/Exec${i}.java`, pos: `class Exec${i} { void run(String arg) throws Exception { new ProcessBuilder("sh", "-c", arg).start(); } }\n`, neg: `class Exec${i} { void run(String arg) throws Exception { new ProcessBuilder("worker_${i}", "--id", arg).start(); } }\n` };
  if (v === 2) return { file: `src/Xml${i}.java`, pos: `class Xml${i} { DocumentBuilderFactory make() throws Exception { DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance(); return dbf; } }\n`, neg: `class Xml${i} { DocumentBuilderFactory make() throws Exception { DocumentBuilderFactory dbf = DocumentBuilderFactory.newInstance(); dbf.setFeature("DISALLOW_DOCTYPE", true); return dbf; } }\n` };
  return { file: `src/Codec${i}.java`, pos: `class Codec${i} { Object read(InputStream raw) throws Exception { ObjectInputStream ois = new ObjectInputStream(raw); return ois.readObject(); } }\n`, neg: `class Codec${i} { Object read(InputStream raw, ObjectInputFilter flt) throws Exception { ObjectInputStream ois = new ObjectInputStream(raw); ois.setObjectInputFilter(flt); return ois.readObject(); } }\n` };
}

function buildCSharpPair(i) {
  const v = i % 4;
  if (v === 0) return { file: `src/Repo${i}.cs`, pos: `class Repo${i} { void Find(SqlConnection c, string id) { var cmd = new SqlCommand($"SELECT id FROM tbl_${i} WHERE id = '{id}'", c); } }\n`, neg: `class Repo${i} { void Find(SqlConnection c, string id) { var cmd = new SqlCommand("SELECT id FROM tbl_${i} WHERE id = @id", c); cmd.Parameters.AddWithValue("@id", id); } }\n` };
  if (v === 1) return { file: `src/Run${i}.cs`, pos: `class Run${i} { ProcessStartInfo Build(string arg) { return new ProcessStartInfo("sh", "-c " + arg); } }\n`, neg: `class Run${i} { ProcessStartInfo Build() { return new ProcessStartInfo("worker_${i}", "--safe"); } }\n` };
  if (v === 2) return { file: `src/Xml${i}.cs`, pos: `class Xml${i} { XmlReaderSettings Build() { return new XmlReaderSettings { DtdProcessing = DtdProcessing.Parse }; } }\n`, neg: `class Xml${i} { XmlReaderSettings Build() { return new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null }; } }\n` };
  return { file: `src/Codec${i}.cs`, pos: `class Codec${i} { object Decode(Stream s) { var fmt = new BinaryFormatter(); return fmt.Deserialize(s); } }\n`, neg: `class Codec${i} { T Decode<T>(Stream s) { return JsonSerializer.Deserialize<T>(s); } }\n` };
}

function buildTerraformPair(i) {
  const v = i % 4;
  if (v === 0) return {
    file: `infra/sg_${i}.tf`,
    pos: `resource "aws_security_group" "sg_${i}" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n`,
    neg: `resource "aws_security_group" "sg_${i}" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["10.${i % 250}.0.0/16"]\n  }\n}\n`,
  };
  if (v === 1) return {
    file: `infra/iam_${i}.tf`,
    pos: `data "aws_iam_policy_document" "doc_${i}" {\n  statement {\n    effect = "Allow"\n    actions = ["*"]\n    resources = ["*"]\n  }\n}\n`,
    neg: `data "aws_iam_policy_document" "doc_${i}" {\n  statement {\n    effect = "Allow"\n    actions = ["s3:GetObject"]\n    resources = ["arn:aws:s3:::bucket-${i}/*"]\n  }\n}\n`,
  };
  if (v === 2) return {
    file: `infra/ec2_${i}.tf`,
    pos: `resource "aws_instance" "node_${i}" {\n  metadata_options {\n    http_tokens = "optional"\n  }\n}\n`,
    neg: `resource "aws_instance" "node_${i}" {\n  metadata_options {\n    http_tokens = "required"\n  }\n}\n`,
  };
  return {
    file: `infra/db_${i}.tf`,
    pos: `resource "aws_db_instance" "db_${i}" {\n  storage_encrypted = false\n  publicly_accessible = true\n}\n`,
    neg: `resource "aws_db_instance" "db_${i}" {\n  storage_encrypted = true\n  publicly_accessible = false\n}\n`,
  };
}

function buildK8sPair(i) {
  const v = i % 4;
  if (v === 0) return {
    kind: 'yaml', file: `deploy/pod_${i}.yaml`,
    pos: `apiVersion: v1\nkind: Pod\nspec:\n  securityContext:\n    runAsNonRoot: true\n  containers:\n    - name: svc-${i}\n      securityContext:\n        privileged: true\n`,
    neg: `apiVersion: v1\nkind: Pod\nspec:\n  securityContext:\n    runAsNonRoot: true\n  containers:\n    - name: svc-${i}\n      securityContext:\n        privileged: false\n`,
  };
  if (v === 1) return {
    kind: 'yaml', file: `deploy/vol_${i}.yaml`,
    pos: `apiVersion: v1\nkind: Pod\nspec:\n  securityContext:\n    runAsNonRoot: true\n  volumes:\n    - name: sock-${i}\n      hostPath:\n        path: /var/run/docker.sock\n  containers:\n    - name: agent-${i}\n`,
    neg: `apiVersion: v1\nkind: Pod\nspec:\n  securityContext:\n    runAsNonRoot: true\n  volumes:\n    - name: work-${i}\n      emptyDir: {}\n  containers:\n    - name: agent-${i}\n`,
  };
  if (v === 2) return {
    kind: 'yaml', file: `deploy/cap_${i}.yaml`,
    pos: `apiVersion: v1\nkind: Pod\nspec:\n  securityContext:\n    runAsNonRoot: true\n  containers:\n    - name: cap-${i}\n      securityContext:\n        capabilities:\n          add:\n            - SYS_ADMIN\n`,
    neg: `apiVersion: v1\nkind: Pod\nspec:\n  securityContext:\n    runAsNonRoot: true\n  containers:\n    - name: cap-${i}\n      securityContext:\n        capabilities:\n          drop:\n            - ALL\n`,
  };
  return {
    kind: 'dockerfile', file: `deploy/Dockerfile.${i}`,
    pos: `FROM alpine:latest\nRUN echo "build-${i}"\nUSER root\n`,
    neg: `FROM alpine:3.20@sha256:${sha40(i).slice(0, 32)}\nRUN echo "build-${i}"\nUSER ${10000 + i}:${10000 + i}\n`,
  };
}

function buildSqlPair(i) {
  const v = i % 4;
  if (v === 0) return { file: `migrations/rls_${i}.sql`, pos: `CREATE POLICY open_del_${i} ON tenant_rec_${i} FOR DELETE USING (true);\n`, neg: `CREATE POLICY scoped_del_${i} ON tenant_rec_${i} FOR DELETE USING (auth.uid() = owner_id);\n` };
  if (v === 1) return { file: `migrations/pol_${i}.sql`, pos: `CREATE POLICY open_${i} ON tenant_rec_${i} FOR UPDATE USING (true) WITH CHECK (true);\n`, neg: `CREATE POLICY scoped_${i} ON tenant_rec_${i} FOR UPDATE USING (auth.uid() = owner_id) WITH CHECK (auth.uid() = owner_id);\n` };
  if (v === 2) return { file: `migrations/fn_${i}.sql`, pos: `CREATE OR REPLACE FUNCTION sync_${i}() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN PERFORM 1; END; $$;\n`, neg: `CREATE OR REPLACE FUNCTION sync_${i}() RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$ BEGIN PERFORM 1; END; $$;\n` };
  return { file: `migrations/grant_${i}.sql`, pos: `GRANT ALL PRIVILEGES ON tenant_rec_${i} TO anon;\n`, neg: `GRANT SELECT ON tenant_rec_${i} TO authenticated;\n` };
}

function buildPkgPair(i) {
  const v = i % 4;
  if (v === 0) return {
    kind: 'manifest', file: 'package.json',
    pos: JSON.stringify({ name: `acme-app-${i}`, scripts: { postinstall: `base64 -d payload_${i}.b64 | sh` } }),
    neg: JSON.stringify({ name: `acme-app-${i}`, scripts: { postinstall: `echo ready_${i}` } }),
  };
  if (v === 1) return {
    kind: 'manifest', file: 'package.json',
    pos: JSON.stringify({ name: `acme-app-${i}`, dependencies: { [`acme-dep-${i}`]: `git+https://git.example.invalid/org/repo-${i}.git#main` } }),
    neg: JSON.stringify({ name: `acme-app-${i}`, dependencies: { [`acme-dep-${i}`]: `git+https://git.example.invalid/org/repo-${i}.git#${sha40(i)}` } }),
  };
  if (v === 2) return {
    kind: 'manifest', file: 'requirements.txt',
    pos: `acme-py-${i} @ git+https://git.example.invalid/org/py-${i}.git@main\n`,
    neg: `acme-py-${i} @ git+https://git.example.invalid/org/py-${i}.git@${sha40(i)}\n`,
  };
  return {
    kind: 'lockfile', file: 'package-lock.json',
    pos: JSON.stringify({ lockfileVersion: 3, packages: { [`node_modules/acme-mod-${i}`]: { version: '1.0.0', resolved: `https://registry.example.invalid/acme-mod-${i}.tgz` } } }),
    neg: JSON.stringify({ lockfileVersion: 3, packages: { [`node_modules/acme-mod-${i}`]: { version: '1.0.0', resolved: `https://registry.example.invalid/acme-mod-${i}.tgz`, integrity: VALID_SRI_DIGEST } } }),
  };
}

function buildHardenedSnapshot(i) {
  return {
    target: `https://app-${i}.example.invalid`,
    headers: {
      'strict-transport-security': `max-age=${31536000 + i * 60}; includeSubDomains`,
      'content-security-policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'strict-origin-when-cross-origin',
      'permissions-policy': 'geolocation=()',
      'cache-control': 'private, no-store',
      'set-cookie': `__Host-sid_${i}=tok_${i}; Secure; HttpOnly; SameSite=${i % 2 === 0 ? 'Strict' : 'Lax'}; Path=/`,
    },
    tls: { protocol: i % 2 === 0 ? 'TLSv1.3' : 'TLSv1.2', certValid: true, daysRemaining: 60 + (i % 90), httpRedirectsToHttps: true },
    probeResponses: [{ path: '/.env', status: 404, contentType: 'text/plain', bodySnippet: 'not found' }],
  };
}

function buildWebPosturePair(i) {
  const neg = buildHardenedSnapshot(i);
  const pos = buildHardenedSnapshot(i);
  const v = i % 4;
  if (v === 0) delete pos.headers['strict-transport-security'];
  else if (v === 1) pos.headers['content-security-policy'] = "default-src 'self'; script-src 'unsafe-eval'";
  else if (v === 2) pos.tls.protocol = 'TLSv1.0';
  else pos.probeResponses = [{ path: '/.env', status: 200, contentType: 'text/plain', bodySnippet: `APP_ID=${i}\nDB_HOST=db\n` }];
  return { pos, neg };
}

function buildWpConfig(i, overrides = {}) {
  const lines = [
    '<?php',
    `define('WP_DEBUG_DISPLAY', ${overrides.debugDisplay === true ? 'true' : 'false'});`,
    `define('DISALLOW_FILE_EDIT', ${overrides.disallowEdit === false ? 'false' : 'true'});`,
    `define('FORCE_SSL_ADMIN', true);`,
    `$table_prefix = 'gt${i}_';`,
    ...WP_KEYS.map((key, k) => `define('${key}', '${overrides[key] !== undefined ? overrides[key] : `K${i}_${k}_a9X!mQ2#vR7$zL4%pT8&wN3*bC6`}');`),
  ];
  return `${lines.join('\n')}\n`;
}

function buildStagingPair(i) {
  const v = i % 4;
  const ov = v === 0 ? { debugDisplay: true } : v === 1 ? { disallowEdit: false } : v === 2 ? { AUTH_KEY: 'put your unique phrase here' } : { NONCE_SALT: 'changeme' };
  return { pos: buildWpConfig(i, ov), neg: buildWpConfig(i) };
}

export const PROVER_SPECS = Object.freeze([
  { id: 'go-ast-prover', ruleId: 'polyglot:go-ast-prover', build: buildGoPair, evalOne: (p, s) => analyzeGoSource(s, p.file) },
  { id: 'rust-ast-prover', ruleId: 'polyglot:rust-ast-prover', build: buildRustPair, evalOne: (p, s) => scanRustSource(s, p.file) },
  { id: 'java-ast-prover', ruleId: 'polyglot:java-ast-prover', build: buildJavaPair, evalOne: (p, s) => scanJavaSource(s, p.file) },
  { id: 'csharp-ast-prover', ruleId: 'polyglot:csharp-ast-prover', build: buildCSharpPair, evalOne: (p, s) => scanCSharpSource(s, p.file) },
  { id: 'terraform-iac-prover', ruleId: 'polyglot:terraform-iac-prover', build: buildTerraformPair, evalOne: (p, s) => scanTerraformSource(s, p.file) },
  { id: 'k8s-iac-prover', ruleId: 'polyglot:k8s-iac-prover', build: buildK8sPair, evalOne: (p, s) => (p.kind === 'dockerfile' ? scanDockerfile(s, p.file) : scanK8sManifest(s, p.file)) },
  { id: 'sql-migration-prover', ruleId: 'polyglot:sql-migration-prover', build: buildSqlPair, evalOne: (p, s) => scanSqlSource(s, p.file) },
  { id: 'pkg-supply-chain-prover', ruleId: 'polyglot:pkg-supply-chain-prover', build: buildPkgPair, evalOne: (p, s) => (p.kind === 'lockfile' ? scanPackageLock(s, { filePath: p.file }) : scanPackageManifest(s, { filePath: p.file })) },
  { id: 'web-posture-auditor', ruleId: 'polyglot:web-posture-auditor', build: buildWebPosturePair, evalOne: (_p, s) => evaluateWebPosture(s, { mode: 'offline-snapshot', now: '2026-11-28T00:00:00Z' }) },
  { id: 'staging-integrity-verifier', ruleId: 'polyglot:staging-integrity-verifier', build: buildStagingPair, evalOne: (_p, s) => auditWpConfigHardening(s, { strict: true }) },
]);

function invokeProver(spec, pair, sample) {
  try {
    const res = spec.evalOne(pair, sample);
    if (!res || res.verdict === 'NOT CHECKED' || res.status === 'NOT CHECKED') return { fired: false, crashed: true };
    return { fired: Array.isArray(res.findings) && res.findings.length > 0, crashed: false };
  } catch {
    return { fired: false, crashed: true };
  }
}

export function runPolyglotCalibration(opts = {}) {
  const startedAt = performance.now();
  const thresholds = { minJudged: MIN_JUDGED, provenBound: PROVEN_BOUND, warningBound: WARNING_BOUND, maxFalsePositiveRate: MAX_FP_RATE };
  const rawTrials = opts.trials === undefined ? DEFAULT_TRIALS : Number(opts.trials);
  if (!Number.isInteger(rawTrials) || rawTrials < 1) {
    return {
      schemaVersion: 1, verdict: 'NOT CHECKED', ok: false,
      reason: `Invalid --trials value "${opts.trials}": must be a positive integer`,
      honestyNotice: HONESTY_NOTICE, trialsPerProver: 0, thresholds,
      provenReadyCount: 0, totalRules: PROVER_SPECS.length,
      totals: { tp: 0, fp: 0, tn: 0, fn: 0 }, crashes: 0,
      durationMs: round4(performance.now() - startedAt), rules: [],
    };
  }

  const rules = [];
  let totalTp = 0; let totalFp = 0; let totalTn = 0; let totalFn = 0; let totalCrashes = 0;
  for (const spec of PROVER_SPECS) {
    let tp = 0; let fp = 0; let tn = 0; let fn = 0; let crashes = 0;
    for (let i = 0; i < rawTrials; i += 1) {
      const pair = spec.build(i);
      const posRes = invokeProver(spec, pair, pair.pos);
      if (posRes.crashed) { crashes += 1; fn += 1; } else if (posRes.fired) tp += 1; else fn += 1;
      const negRes = invokeProver(spec, pair, pair.neg);
      if (negRes.crashed) { crashes += 1; fp += 1; } else if (negRes.fired) fp += 1; else tn += 1;
    }
    const n = tp + fp;
    const fpr = n > 0 ? fp / n : null;
    const lb = wilsonLowerBound(tp, n);
    const controlPair = rawTrials > 0 && tp > 0 && fp === 0;
    const meetsSovereign95Bound = Boolean(
      controlPair && crashes === 0 && n >= MIN_JUDGED && fpr !== null && fpr < MAX_FP_RATE && lb !== null && lb >= PROVEN_BOUND,
    );
    totalTp += tp; totalFp += fp; totalTn += tn; totalFn += fn; totalCrashes += crashes;
    rules.push({
      ruleId: spec.ruleId, prover: spec.id, positiveCases: rawTrials, negativeCases: rawTrials,
      tp, fp, tn, fn, n, crashes,
      precision: round4(n > 0 ? tp / n : null), recall: round4((tp + fn) > 0 ? tp / (tp + fn) : null),
      falsePositiveRate: round4(fpr), wilsonLowerBound: round4(lb), controlPair, meetsSovereign95Bound,
    });
  }

  const provenReadyCount = rules.filter((r) => r.meetsSovereign95Bound).length;
  const verdict = provenReadyCount === rules.length && totalFp === 0 && totalCrashes === 0 ? 'PASSED' : 'BLOCKED';
  return {
    schemaVersion: 1, verdict, ok: verdict === 'PASSED', reason: null,
    honestyNotice: HONESTY_NOTICE, trialsPerProver: rawTrials, thresholds,
    provenReadyCount, totalRules: rules.length,
    totals: { tp: totalTp, fp: totalFp, tn: totalTn, fn: totalFn },
    overallPrecision: round4((totalTp + totalFp) > 0 ? totalTp / (totalTp + totalFp) : null),
    overallRecall: round4((totalTp + totalFn) > 0 ? totalTp / (totalTp + totalFn) : null),
    overallFalsePositiveRate: round4((totalTp + totalFp) > 0 ? totalFp / (totalTp + totalFp) : null),
    crashes: totalCrashes, durationMs: round4(performance.now() - startedAt), rules,
  };
}

function parseCli(argv) {
  const opts = { out: null, json: false, trials: DEFAULT_TRIALS, error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg === '--trials') opts.trials = i + 1 < argv.length ? argv[++i] : '';
    else if (arg.startsWith('--trials=')) opts.trials = arg.slice(9);
    else opts.error = `Unknown or incomplete argument: ${arg}`;
  }
  return opts;
}

function runCli(argv) {
  const opts = parseCli(argv);
  if (opts.error) { process.stderr.write(`NOT CHECKED: ${opts.error}\n`); process.exitCode = 2; return; }
  const report = runPolyglotCalibration({ trials: opts.trials });
  if (opts.out && report.verdict !== 'NOT CHECKED') {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else if (report.verdict === 'NOT CHECKED') process.stderr.write(`NOT CHECKED: ${report.reason}\n`);
  else {
    const t = report.totals;
    process.stdout.write(`Polyglot Calibration [${report.verdict}]: ${report.provenReadyCount}/${report.totalRules} provers >=${PROVEN_BOUND} Wilson LB (tp=${t.tp} fp=${t.fp} tn=${t.tn} fn=${t.fn} crashes=${report.crashes} ${report.durationMs}ms)\n`);
  }
  if (report.verdict === 'NOT CHECKED') process.exitCode = 2;
  else if (report.verdict !== 'PASSED') process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) runCli(process.argv.slice(2));
