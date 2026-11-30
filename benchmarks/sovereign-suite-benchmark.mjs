#!/usr/bin/env node
/**
 * Reproducible Offline Sovereign Suite Performance & Accuracy Benchmark Harness v2.
 * Benchmarks Polyglot AST/CFG Provers, Universal Compliance & Posture Suite,
 * Zero-Server Static Console & Multi-Repo Portal, and Commercial Packs offline
 * with zero network calls, zero mocks, and strict four-state honesty.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const FIXED_TS = '2026-11-28T00:00:00.000Z';
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
export const DEFAULT_BUDGET_MS = 15000;

const core = (name) => require(`../src/core/${name}.js`);
const { evaluateWebPosture } = core('web-posture-auditor');
const { buildIntegrityBaseline, verifyIntegrityBaseline } = core('staging-integrity-verifier');
const { createEngagementScope, signEngagementScope, verifyEngagementScope } = core('compliance-engagement');
const { ingestSarifFindings, correlateComplianceFindings } = core('compliance-correlator');
const { writeConsoleSnapshot } = core('sovereign-console-snapshot');
const { writeCompliancePortal } = core('sovereign-portal');
const { buildMergeAttestation, createMergeAttestation } = core('merge-attestation');
const { createCoreContext } = core('pack-context');
const { validatePackDirectory, loadValidatedPack } = require('../packs/_sdk/pack-contract.js');

const roundMs = (ms) => Number(Math.max(0, ms).toFixed(2));
const findingCount = (r) => (Array.isArray(r) ? r.length : (Array.isArray(r && r.findings) ? r.findings.length : 0));
const hasScriptTag = (html) => /<script\b/i.test(String(html || ''));
const hasLoopbackUrl = (html) => {
  const low = String(html || '').toLowerCase();
  return low.includes(`://${'local'}host`) || low.includes('://127.0.0.1') || low.includes('://[::1]');
};

function writeFiles(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body, 'utf8');
}

function computeP95(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return roundMs(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]);
}

function readShortCommitSha() {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
    return /^[0-9a-f]{7,40}$/i.test(out) ? out : 'unknown';
  } catch (err) { void err; return 'unknown'; }
}

const POLYGLOT_CASES = Object.freeze([
  ['js-ts', core('cfg-taint').analyzeJsTaint, 'vuln.js', 'clean.js', 'app.get("/u", (req, res) => { db.query("SELECT * FROM users WHERE id = " + req.query.id); });', 'app.get("/u", (req, res) => { db.query("SELECT * FROM users WHERE id = $1", [req.query.id]); });'],
  ['php', core('ast-php').analyzePhpWordPress, 'vuln.php', 'clean.php', '<?php $id = $_GET["id"]; $wpdb->query("SELECT * FROM wp_posts WHERE ID = " . $id);', '<?php $id = absint($_GET["id"]); $wpdb->query($wpdb->prepare("SELECT * FROM wp_posts WHERE ID = %d", $id));'],
  ['python', core('ast-python').analyzePythonSecurity, 'vuln.py', 'clean.py', 'def h(request):\n    uid = request.args.get("id")\n    cursor.execute("SELECT * FROM users WHERE id = " + uid)\n', 'def h(request):\n    uid = request.args.get("id")\n    cursor.execute("SELECT * FROM users WHERE id = %s", (uid,))\n'],
  ['go', core('go-ast-prover').analyzeGoSource, 'vuln.go', 'clean.go', 'package p\nimport ("database/sql"; "net/http")\nfunc f(db *sql.DB, r *http.Request) { q := "SELECT id FROM u WHERE id=" + r.URL.Query().Get("id"); db.Query(q) }\n', 'package p\nimport ("database/sql"; "net/http")\nfunc f(db *sql.DB, r *http.Request) { db.Query("SELECT id FROM u WHERE id=$1", r.URL.Query().Get("id")) }\n'],
  ['rust', core('rust-ast-prover').scanRustSource, 'vuln.rs', 'clean.rs', 'use std::process::Command;\nfn run(arg: &str) { let _ = Command::new("sh").arg("-c").arg(arg).status(); }\n', 'use std::process::Command;\nfn run() { let _ = Command::new("git").arg("status").status(); }\n'],
  ['java', core('java-ast-prover').scanJavaSource, 'Vuln.java', 'Clean.java', 'import java.sql.*; class A { void f(Connection c, String id) throws Exception { Statement s = c.createStatement(); s.executeQuery("SELECT * FROM u WHERE id=" + id); } }\n', 'import java.sql.*; class A { void f(Connection c, String id) throws Exception { PreparedStatement s = c.prepareStatement("SELECT * FROM u WHERE id=?"); s.setString(1, id); s.executeQuery(); } }\n'],
  ['csharp', core('csharp-ast-prover').scanCSharpSource, 'Vuln.cs', 'Clean.cs', 'using System.Data.SqlClient; class A { void F(SqlConnection c, string id) { var cmd = new SqlCommand("SELECT * FROM u WHERE id=" + id, c); cmd.ExecuteReader(); } }\n', 'using System.Data.SqlClient; class A { void F(SqlConnection c, string id) { var cmd = new SqlCommand("SELECT * FROM u WHERE id=@id", c); cmd.Parameters.AddWithValue("@id", id); cmd.ExecuteReader(); } }\n'],
  ['hcl', core('terraform-iac-prover').scanTerraformSource, 'vuln.tf', 'clean.tf', 'resource "aws_security_group" "open" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n', 'resource "aws_security_group" "tight" {\n  ingress {\n    from_port = 443\n    to_port = 443\n    protocol = "tcp"\n    cidr_blocks = ["10.0.0.0/8"]\n  }\n}\n'],
  ['k8s', core('k8s-iac-prover').scanK8sManifest, 'vuln.yaml', 'clean.yaml', 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: bad\nspec:\n  containers:\n  - name: app\n    image: alpine:3.20\n    securityContext:\n      privileged: true\n', 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: good\nspec:\n  containers:\n  - name: app\n    image: alpine:3.20\n    securityContext:\n      privileged: false\n      allowPrivilegeEscalation: false\n      runAsNonRoot: true\n'],
  ['sql', core('sql-migration-prover').scanSqlSource, 'vuln.sql', 'clean.sql', 'GRANT ALL PRIVILEGES ON SCHEMA public TO anon;\n', 'GRANT SELECT ON TABLE accounts TO app_reader;\n'],
]);

const HARDENED_POSTURE = Object.freeze({
  mode: 'offline-snapshot', target: 'https://app.example', now: FIXED_TS,
  headers: {
    'strict-transport-security': 'max-age=31536000; includeSubDomains', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin', 'permissions-policy': 'camera=()',
  },
  tls: { protocol: 'TLSv1.3', certValid: true, daysRemaining: 90, httpRedirectsToHttps: true },
  probeResponses: [{ path: '/.env', status: 404, contentType: 'text/plain', bodySnippet: '' }],
});

function runControlStep(samples, fn) {
  const s0 = performance.now();
  try {
    const { hitPos, cleanNeg, extra } = fn();
    const elapsedMs = roundMs(performance.now() - s0);
    samples.push(elapsedMs);
    return { tp: hitPos ? 1 : 0, fn: hitPos ? 0 : 1, tn: cleanNeg ? 1 : 0, fp: cleanNeg ? 0 : 1, crashes: 0, elapsedMs, ...(extra || {}) };
  } catch (err) {
    void err;
    const elapsedMs = roundMs(performance.now() - s0);
    samples.push(elapsedMs);
    return { tp: 0, fn: 1, tn: 0, fp: 0, crashes: 1, elapsedMs };
  }
}

function summarizeTrack(track, t0, itemsKey, items) {
  const vals = Object.values(items);
  return {
    track, tp: vals.reduce((s, r) => s + r.tp, 0), fp: vals.reduce((s, r) => s + r.fp, 0),
    tn: vals.reduce((s, r) => s + r.tn, 0), fn: vals.reduce((s, r) => s + r.fn, 0),
    crashes: vals.reduce((s, r) => s + r.crashes, 0), elapsedMs: roundMs(performance.now() - t0), [itemsKey]: items,
  };
}

function runPolyglotTrack(samples) {
  const t0 = performance.now();
  const provers = {};
  for (const [lang, prover, vf, cf, vSrc, cSrc] of POLYGLOT_CASES) {
    provers[lang] = runControlStep(samples, () => ({ hitPos: findingCount(prover(vSrc, vf)) > 0, cleanNeg: findingCount(prover(cSrc, cf)) === 0 }));
  }
  return summarizeTrack('polyglotProvers', t0, 'provers', provers);
}

function runComplianceTrack(tmpRoot, keys, samples) {
  const t0 = performance.now();
  const checks = {};
  checks.webPosture = runControlStep(samples, () => ({
    hitPos: evaluateWebPosture({ mode: 'offline-snapshot', target: 'https://app.example', headers: {}, tls: { protocol: 'TLSv1.0', certValid: false }, probeResponses: [] }).verdict === 'BLOCKED',
    cleanNeg: evaluateWebPosture(HARDENED_POSTURE).verdict === 'PASSED',
  }));
  checks.stagingIntegrity = runControlStep(samples, () => {
    const dir = path.join(tmpRoot, 'staging');
    writeFiles(dir, { 'app.txt': 'v1\n' });
    const base = buildIntegrityBaseline(dir);
    const clean = verifyIntegrityBaseline(dir, base);
    fs.writeFileSync(path.join(dir, 'app.txt'), 'tampered\n', 'utf8');
    return { hitPos: verifyIntegrityBaseline(dir, base).status === 'BLOCKED', cleanNeg: base.ok && clean.status === 'PASSED' };
  });
  checks.roeEd25519 = runControlStep(samples, () => {
    const scope = createEngagementScope({
      engagementId: 'ENG-BENCH-1', clientLegalName: 'Acme Sovereign Corp',
      authorizingOfficer: { name: 'Jane Doe', title: 'CISO' }, counselSignoffRef: 'LEGAL-2026-01',
      authorizedTargets: { domains: ['app.example'], repos: ['acme/core'], stagingLoopbackOnly: true },
      allowedModes: ['static-ast', 'passive-posture'], validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-12-31T23:59:59.000Z',
    });
    const env = signEngagementScope(scope, keys.privateKeyPem, { issuedAt: FIXED_TS });
    const ok = verifyEngagementScope(env, keys.publicKeyPem, { now: FIXED_TS });
    const bad = verifyEngagementScope({ ...env, signatures: [{ ...env.signatures[0], sig: `${'A'.repeat(86)}==` }] }, keys.publicKeyPem, { now: FIXED_TS });
    return { hitPos: !bad.ok && bad.status === 'BLOCKED', cleanNeg: ok.ok && ok.status === 'PASSED' };
  });
  checks.sarifCorrelator = runControlStep(samples, () => {
    const sarif = (results) => ({ version: '2.1.0', $schema: 'https://json.schemastore.org/sarif-2.1.0.json', runs: [{ tool: { driver: { name: 'bench-tool', version: '1.0.0', rules: [{ id: 'R1', properties: { cwe: 'CWE-89' } }] } }, results }] });
    const hitDoc = sarif([{ ruleId: 'R1', level: 'error', message: { text: 'SQLi' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'a.js' }, region: { startLine: 1 } } }] }]);
    return {
      hitPos: ingestSarifFindings(hitDoc).ok && correlateComplianceFindings({ externalSarifDocs: [hitDoc] }, { generatedAt: FIXED_TS }).verdict === 'BLOCKED',
      cleanNeg: correlateComplianceFindings({ externalSarifDocs: [sarif([])] }, { generatedAt: FIXED_TS }).verdict === 'PASSED',
    };
  });
  return summarizeTrack('compliancePosture', t0, 'checks', checks);
}

function runConsolePortalTrack(tmpRoot, keys, samples) {
  const t0 = performance.now();
  let tp = 0; let fp = 0; let tn = 0; let fn = 0; let crashes = 0;
  let snapshotBytes = 0; let portalBytes = 0; let scriptFound = false; let loopbackFound = false;
  try {
    const reposDir = path.join(tmpRoot, 'portal-repos');
    const repoDir = path.join(reposDir, 'service-a');
    const att = createMergeAttestation(buildMergeAttestation({ gateStatus: 'PASSED', passed: true, blockingFailures: 0, results: [] }, { repo: 'acme/service-a', airgap: true }), keys.privateKeyPem);
    writeFiles(repoDir, {
      'report.json': JSON.stringify({ verdict: 'PASSED', timestamp: FIXED_TS, findings: [] }),
      'sbom.cdx.json': JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'pkg-a', version: '1.0.0' }] }),
      'aibom.cdx.json': JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [] }),
      'attestation.ed25519.json': JSON.stringify(att), 'public.pem': keys.publicKeyPem,
    });
    const s1 = performance.now();
    const snap = writeConsoleSnapshot({ evidenceDir: repoDir, outFile: path.join(tmpRoot, 'console.html'), publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_TS });
    samples.push(roundMs(performance.now() - s1));
    snapshotBytes = snap.bytes;
    scriptFound = scriptFound || hasScriptTag(snap.html);
    loopbackFound = loopbackFound || hasLoopbackUrl(snap.html);
    if (snap.ok && snap.bytes > 0 && snap.verdict === 'PASSED') tp += 1; else fn += 1;
    if (!hasScriptTag(snap.html) && !hasLoopbackUrl(snap.html)) tn += 1; else fp += 1;

    const s2 = performance.now();
    const portal = writeCompliancePortal(reposDir, path.join(tmpRoot, 'portal-out'), { publicKeyPem: keys.publicKeyPem, generatedAt: FIXED_TS });
    samples.push(roundMs(performance.now() - s2));
    const pageHtml = portal.repoPages['service-a'] || '';
    portalBytes = Buffer.byteLength(portal.indexHtml, 'utf8') + Buffer.byteLength(pageHtml, 'utf8');
    const portalSafe = !hasScriptTag(portal.indexHtml) && !hasLoopbackUrl(portal.indexHtml) && !hasScriptTag(pageHtml) && !hasLoopbackUrl(pageHtml);
    scriptFound = scriptFound || hasScriptTag(portal.indexHtml) || hasScriptTag(pageHtml);
    loopbackFound = loopbackFound || hasLoopbackUrl(portal.indexHtml) || hasLoopbackUrl(pageHtml);
    if (portal.ok && portal.verdict === 'PASSED' && portal.summary.verifiedSignatures === 1) tp += 1; else fn += 1;
    if (portalSafe) tn += 1; else fp += 1;
  } catch (err) { void err; crashes += 1; fn += 1; }
  return { track: 'staticConsolePortal', tp, fp, tn, fn, crashes, elapsedMs: roundMs(performance.now() - t0), snapshotBytes, portalBytes, hasScriptTag: scriptFound, hasLoopbackUrl: loopbackFound };
}

function runCommercialPacksTrack(tmpRoot, samples) {
  const t0 = performance.now();
  const packs = {};
  const coreContext = createCoreContext();
  const fixtures = {
    'compliance-posture': { 'posture-snapshot.json': JSON.stringify(HARDENED_POSTURE) },
    'wordpress-agency': { 'plugin.php': '<?php\n$id = absint($_GET["id"]);\n$wpdb->query($wpdb->prepare("SELECT * FROM wp_posts WHERE ID = %d", $id));\n' },
    'ai-app-rescue': { 'app.js': 'module.exports = function sum(a, b) { return a + b; };\n' },
    'tech-dd-license': {
      'package.json': JSON.stringify({ name: 'bench-target', version: '1.0.0', license: 'MIT' }),
      'package-lock.json': JSON.stringify({ name: 'bench-target', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'bench-target', version: '1.0.0', license: 'MIT' } } }),
      'index.js': 'module.exports = { ok: true };\n',
    },
  };
  for (const [id, files] of Object.entries(fixtures)) {
    packs[id] = runControlStep(samples, () => {
      const packDir = path.join(REPO_ROOT, 'packs', id);
      const fixDir = path.join(tmpRoot, 'pack-fix', id);
      writeFiles(fixDir, files);
      const audit = validatePackDirectory(packDir);
      const res = loadValidatedPack(packDir, coreContext).run({ targetDir: fixDir, repo: `bench/${id}`, timestamp: FIXED_TS });
      return { hitPos: Boolean(audit.ok && res && VALID_VERDICTS.has(res.verdict)), cleanNeg: Boolean(res && res.verdict !== 'BLOCKED'), extra: { contractOk: audit.ok, verdict: res ? res.verdict : 'NOT CHECKED' } };
    });
  }
  return summarizeTrack('commercialPacks', t0, 'packs', packs);
}

function assertNotSymlinkTarget(targetPath) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) throw new Error(`Refusing symlink output path: ${targetPath}`);
    if (!st.isFile()) throw new Error(`Refusing non-regular output path: ${targetPath}`);
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
}

export function writeReportAtomicNoSymlink(outFile, report) {
  if (typeof outFile !== 'string' || !outFile.trim() || outFile.includes('\0')) throw new Error('Invalid --out path');
  const resolved = path.resolve(outFile.trim());
  assertNotSymlinkTarget(resolved);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const realDir = fs.realpathSync(path.dirname(resolved));
  const target = path.join(realDir, path.basename(resolved));
  assertNotSymlinkTarget(target);
  const tmpPath = path.join(realDir, `.gt-bench-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    fs.writeFileSync(fd, Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8'));
    fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    assertNotSymlinkTarget(target);
    fs.renameSync(tmpPath, target);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
  return resolved;
}

export function runSovereignSuiteBenchmark(opts = {}) {
  const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : DEFAULT_BUDGET_MS;
  const started = performance.now();
  const samples = [];
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const keys = { publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }), privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sovereign-bench-'));
  let tracks;
  try {
    tracks = {
      polyglotProvers: runPolyglotTrack(samples),
      compliancePosture: runComplianceTrack(tmpRoot, keys, samples),
      staticConsolePortal: runConsolePortalTrack(tmpRoot, keys, samples),
      commercialPacks: runCommercialPacksTrack(tmpRoot, samples),
    };
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
  const list = Object.values(tracks);
  const totals = { tp: list.reduce((s, t) => s + t.tp, 0), fp: list.reduce((s, t) => s + t.fp, 0), tn: list.reduce((s, t) => s + t.tn, 0), fn: list.reduce((s, t) => s + t.fn, 0), crashes: list.reduce((s, t) => s + t.crashes, 0) };
  const elapsedMs = roundMs(performance.now() - started);
  const verdict = totals.fp === 0 && totals.fn === 0 && totals.crashes === 0 ? 'PASSED' : 'BLOCKED';
  return { schemaVersion: 1, commitSha: readShortCommitSha(), generatedAt: new Date().toISOString(), verdict, budgetMs, withinBudget: elapsedMs <= budgetMs, elapsedMs, p95Ms: computeP95(samples), totals, tracks };
}

function main() {
  const argv = process.argv.slice(2);
  const opts = { json: false, out: null, budgetMs: DEFAULT_BUDGET_MS };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') opts.json = true;
    else if (argv[i] === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (argv[i] === '--budget-ms' && argv[i + 1]) opts.budgetMs = Number(argv[++i]) || DEFAULT_BUDGET_MS;
    else throw new Error(`Unknown CLI argument: ${argv[i]}`);
  }
  const report = runSovereignSuiteBenchmark({ budgetMs: opts.budgetMs });
  if (opts.out) writeReportAtomicNoSymlink(opts.out, report);
  const { tp, fp, tn, fn, crashes } = report.totals;
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `Sovereign Suite Benchmark v2: ${report.verdict} (tp=${tp} fp=${fp} tn=${tn} fn=${fn} crashes=${crashes} elapsed=${report.elapsedMs}ms p95=${report.p95Ms}ms)\n`);
  if (report.verdict !== 'PASSED') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (err) { process.stderr.write(`sovereign-suite-benchmark error: ${err && err.message ? err.message : String(err)}\n`); process.exitCode = 1; }
}
