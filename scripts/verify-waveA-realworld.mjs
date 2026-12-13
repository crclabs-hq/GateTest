#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { validateAllPacks, validatePackDirectory, checkCoreIsolation } = require(path.join(DEFAULT_REPO_ROOT, 'packs/_sdk/pack-contract.js'));
const { validateSarif210 } = require(path.join(DEFAULT_REPO_ROOT, 'src/core/sarif-validator.js'));
const { generateAttestationKeypair, verifyMergeAttestation, dssePae } = require(path.join(DEFAULT_REPO_ROOT, 'src/core/merge-attestation.js'));
const { generateAibom } = require(path.join(DEFAULT_REPO_ROOT, 'src/core/aibom-cyclonedx.js'));
const { writeFileAtomic } = require(path.join(DEFAULT_REPO_ROOT, 'src/core/sovereign-gate.js'));

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const FIXTURE_COMMIT = '0123456789abcdef0123456789abcdef01234567';
const FIXTURE_REPO = 'waveA-realworld-fixture';
export const WAVE_A_PACKS = Object.freeze([
  Object.freeze({ id: 'ai-app-rescue', locLimit: 1000 }),
  Object.freeze({ id: 'wordpress-agency', locLimit: 1200 }),
  Object.freeze({ id: 'tech-dd-license', locLimit: 1200 }),
]);

export function readRegularFileSafe(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) return { ok: false, reason: 'not-regular-file', content: null };
    return { ok: true, reason: null, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, reason: 'symlink', content: null };
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { ok: false, reason: 'missing', content: null };
    return { ok: false, reason: err && err.code ? err.code : 'read-error', content: null };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function lstatIfPresent(targetPath) {
  try { return fs.lstatSync(targetPath); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

export function parseArgs(argv) {
  const opts = { out: null, json: false, packsDir: null, repoRoot: DEFAULT_REPO_ROOT, auditCli: null, requireVerified: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--require-verified') opts.requireVerified = true;
    else if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg.startsWith('--packs-dir=')) opts.packsDir = arg.slice(12);
    else if (arg === '--packs-dir' && argv[i + 1]) opts.packsDir = argv[++i];
    else if (arg.startsWith('--repo-root=')) opts.repoRoot = path.resolve(arg.slice(12));
    else if (arg === '--repo-root' && argv[i + 1]) opts.repoRoot = path.resolve(argv[++i]);
    else if (arg.startsWith('--audit-cli=')) opts.auditCli = path.resolve(arg.slice(12));
    else if (arg === '--audit-cli' && argv[i + 1]) opts.auditCli = path.resolve(argv[++i]);
    else throw new RangeError(`Unknown argument: ${arg}`);
  }
  return opts;
}

function auditPacksRoot(repoRoot, packsDir) {
  const coreIsolation = checkCoreIsolation(repoRoot);
  if (path.resolve(packsDir) === path.resolve(repoRoot, 'packs')) {
    const all = validateAllPacks(repoRoot);
    return {
      ok: all.ok && coreIsolation.ok, coreIsolation,
      packs: all.packs.map((p) => ({ id: p.packId, ok: p.ok, loc: p.loc, violations: p.violations })),
      violations: all.violations,
    };
  }
  const violations = [...coreIsolation.violations];
  const packs = [];
  let entries = [];
  try { entries = fs.readdirSync(packsDir, { withFileTypes: true }); } catch (err) {
    if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) violations.push(`Failed to read packsDir "${packsDir}": ${err ? err.message : 'unreadable'}`);
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '_sdk' || entry.name.startsWith('.')) continue;
    const full = path.join(packsDir, entry.name);
    const st = lstatIfPresent(full);
    if (!st) continue;
    if (entry.isSymbolicLink() || st.isSymbolicLink()) { violations.push(`packs/${entry.name}: symlinks are forbidden in packs/`); continue; }
    if (!st.isDirectory()) continue;
    const res = validatePackDirectory(full);
    packs.push({ id: res.packId, ok: res.ok, loc: res.loc, violations: res.violations });
    violations.push(...res.violations);
  }
  return { ok: violations.length === 0, coreIsolation, packs, violations };
}

function writeFiles(rootDir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

function buildFixturesForPack(packId, workDir) {
  const vulnDir = path.join(workDir, 'vuln');
  const cleanDir = path.join(workDir, 'clean');
  fs.mkdirSync(vulnDir, { recursive: true });
  fs.mkdirSync(cleanDir, { recursive: true });

  if (packId === 'ai-app-rescue') {
    const sqlSink = 'SELECT * FROM users WHERE id = ' + '$' + '{id}';
    const rlsFixture = [
      ['ALTER', 'TABLE users DISABLE ROW LEVEL SECURITY;'].join(' '),
      ['CREATE', 'INDEX idx_users_email ON users(email);'].join(' '),
      '',
    ].join('\n');
    writeFiles(vulnDir, {
      'package.json': JSON.stringify({ name: 'vibe-vuln', version: '1.0.0', dependencies: { next: '15.0.0', openai: '4.70.0' } }, null, 2),
      'app/api/admin/route.js': `'use strict';\nconst { exec } = require('node:child_process');\nexports.GET = async (req, db) => { const id = req.query.id; exec(req.body.cmd); return db.query(\`${sqlSink}\`); };\n`,
      'migrations/001_rls.sql': rlsFixture,
    });
    writeFiles(cleanDir, {
      'package.json': JSON.stringify({ name: 'vibe-clean', version: '1.0.0', dependencies: { next: '15.0.0' } }, null, 2),
      'app/api/health/route.js': "'use strict';\nexports.GET = async (db) => db.query('SELECT id FROM users WHERE id = $1', [1]);\n",
    });
    return { vulnDir, cleanDir };
  }
  if (packId === 'wordpress-agency') {
    writeFiles(vulnDir, {
      'package.json': JSON.stringify({ name: 'wp-vuln', version: '1.0.0', license: 'GPL-2.0-or-later' }, null, 2),
      'plugin.php': "<?php\n$id = $_GET['id'];\n$wpdb->query(\"SELECT * FROM wp_posts WHERE ID = $id\");\nadd_action('wp_ajax_nopriv_save', function() { update_option('site_flag', '1'); });\nregister_rest_route('demo/v1', '/items', ['methods' => 'POST', 'permission_callback' => '__return_true']);\n",
    });
    writeFiles(cleanDir, {
      'package.json': JSON.stringify({ name: 'wp-clean', version: '1.0.0', license: 'GPL-2.0-or-later' }, null, 2),
      'plugin.php': "<?php\n$id = absint($_GET['id']);\n$wpdb->query($wpdb->prepare('SELECT * FROM wp_posts WHERE ID = %d', $id));\nadd_action('wp_ajax_save', function() { check_ajax_referer('n'); if (current_user_can('manage_options')) { update_option('site_flag', '1'); } });\n",
    });
    return { vulnDir, cleanDir };
  }
  const vulnPkgs = {
    '': { name: 'dd-vuln', version: '1.0.0', license: 'MIT', dependencies: { 'dep-a': '1.0.0', openai: '4.70.0' } },
    'node_modules/dep-a': { version: '1.0.0', license: 'MIT', dependencies: { 'dep-b': '1.0.0' } },
    'node_modules/dep-b': { version: '1.0.0', license: 'Apache-2.0', dependencies: { 'agpl-leaf': '1.0.0' } },
    'node_modules/agpl-leaf': { version: '1.0.0', license: 'AGPL-3.0-only' },
    'node_modules/openai': { version: '4.70.0', license: 'Apache-2.0' },
  };
  const cleanPkgs = {
    '': { name: 'dd-clean', version: '1.0.0', license: 'MIT', dependencies: { 'mit-util': '1.0.0' } },
    'node_modules/mit-util': { version: '1.0.0', license: 'MIT' },
  };
  writeFiles(vulnDir, {
    'package.json': JSON.stringify({ name: 'dd-vuln', version: '1.0.0', license: 'MIT', dependencies: { 'dep-a': '1.0.0', openai: '4.70.0' } }, null, 2),
    'package-lock.json': JSON.stringify({ name: 'dd-vuln', version: '1.0.0', lockfileVersion: 3, packages: vulnPkgs }, null, 2),
    'src/server.js': [
      "'use strict';",
      "exports.find = (req, db) => {",
      "  const sql = 'SELECT * FROM accounts WHERE id = ' + req.query.id;",
      "  return db.query(sql);",
      "};",
      "",
    ].join('\n'),
  });
  writeFiles(cleanDir, {
    'package.json': JSON.stringify({ name: 'dd-clean', version: '1.0.0', license: 'MIT', dependencies: { 'mit-util': '1.0.0' } }, null, 2),
    'package-lock.json': JSON.stringify({ name: 'dd-clean', version: '1.0.0', lockfileVersion: 3, packages: cleanPkgs }, null, 2),
    'src/index.js': "'use strict';\nexports.add = (a, b) => Number(a) + Number(b);\n",
  });
  return { vulnDir, cleanDir };
}

function verifyCycloneDx16(targetDir, workDir, childTmp) {
  const start = Date.now();
  const bom = generateAibom(targetDir);
  const bomPath = path.join(workDir, 'aibom.cdx.json');
  fs.writeFileSync(bomPath, `${JSON.stringify(bom, null, 2)}\n`, 'utf8');
  const res = spawnSync(
    'cyclonedx', ['validate', '--input-file', bomPath, '--input-format', 'json', '--input-version', 'v1_6', '--fail-on-errors'],
    { encoding: 'utf8', timeout: 15000, env: { ...process.env, TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp } },
  );
  const durationMs = Date.now() - start;
  const components = (bom.components || []).length;
  if (res.error && res.error.code === 'ENOENT') return { status: 'NOT CHECKED', reason: 'cyclonedx-cli-not-installed', components, durationMs };
  if (!res.error && res.status === 0) return { status: 'PASSED', exitCode: 0, components, durationMs };
  const detail = (res.stderr || res.stdout || (res.error ? res.error.message : 'cyclonedx-validate-failed')).trim().slice(0, 240);
  return { status: 'BLOCKED', exitCode: res.status ?? 1, reason: detail, components, durationMs };
}

function verifyDsseFile(attestPath, publicKeyPem, expectedVerdict) {
  const readRes = readRegularFileSafe(attestPath);
  if (!readRes.ok) return { status: 'BLOCKED', ok: false, rawCryptoVerified: false, reason: `attestation unreadable (${readRes.reason})` };
  let doc;
  try { doc = JSON.parse(readRes.content); } catch (err) {
    return { status: 'BLOCKED', ok: false, rawCryptoVerified: false, reason: `invalid attestation JSON: ${err.message}` };
  }
  const checked = verifyMergeAttestation(doc, publicKeyPem, { repo: FIXTURE_REPO, commitSha: FIXTURE_COMMIT, requireVerdict: expectedVerdict });
  let rawCryptoVerified = false;
  if (checked.ok && doc && typeof doc.payloadType === 'string' && typeof doc.payload === 'string' && Array.isArray(doc.signatures) && doc.signatures[0]) {
    rawCryptoVerified = crypto.verify(null, dssePae(doc.payloadType, Buffer.from(doc.payload, 'base64')), crypto.createPublicKey(publicKeyPem), Buffer.from(doc.signatures[0].sig, 'base64'));
  }
  const ok = Boolean(checked.ok && rawCryptoVerified);
  return { status: ok ? 'PASSED' : 'BLOCKED', ok, keyId: checked.keyId || null, rawCryptoVerified, reason: ok ? null : (checked.reason || 'raw-ed25519-verify-failed') };
}

function runAuditCliCase({ auditCliPath, packsDir, packId, fixtureDir, outDir, keyPath, childTmp }) {
  const start = Date.now();
  fs.mkdirSync(outDir, { recursive: true });
  const res = spawnSync(
    process.execPath,
    [auditCliPath, fixtureDir, `--profile=${packId}`, `--packs-dir=${packsDir}`, '--format=json,sarif', `--out-dir=${outDir}`, '--attest', `--key=${keyPath}`, `--repo=${FIXTURE_REPO}`, `--commit=${FIXTURE_COMMIT}`, '--branch=main'],
    { encoding: 'utf8', timeout: 30000, env: { ...process.env, TMPDIR: childTmp, TMP: childTmp, TEMP: childTmp, GATETEST_AIRGAP: '1' } },
  );
  const reportRead = readRegularFileSafe(path.join(outDir, 'report.json'));
  const sarifRead = readRegularFileSafe(path.join(outDir, 'report.sarif.json'));
  let report = null;
  if (reportRead.ok) { try { report = JSON.parse(reportRead.content); } catch (err) { void err; } }
  let sarif = { ok: false, errors: [`SARIF unreadable (${sarifRead.reason})`] };
  if (sarifRead.ok) {
    try { sarif = validateSarif210(JSON.parse(sarifRead.content)); } catch (err) { sarif = { ok: false, errors: [`SARIF invalid JSON: ${err.message}`] }; }
  }
  const crashed = Boolean(res.error || res.signal || (res.status !== 0 && res.status !== 1 && res.status !== 2) || !report);
  const summary = report && report.summary ? report.summary : {};
  return {
    crashed, exitCode: res.status, verdict: report ? report.verdict : 'CRASHED',
    blockingCount: Number(summary.blockingCount) || 0, advisoryCount: Number(summary.advisoryCount) || 0,
    notCheckedCount: Number(summary.notCheckedCount) || 0, sarif,
    attestPath: path.join(outDir, 'attestation.dsse.json'), durationMs: Date.now() - start,
    error: crashed ? (res.error ? res.error.message : (res.stderr || res.stdout || 'audit-cli-crashed').trim().slice(0, 240)) : null,
  };
}

function verifySingleWaveAPack(spec, ctx) {
  const start = Date.now();
  const packDir = path.join(ctx.packsDir, spec.id);
  const manifestRead = readRegularFileSafe(path.join(packDir, 'pack.json'));
  if (!manifestRead.ok && manifestRead.reason === 'missing') {
    return { id: spec.id, status: 'NOT CHECKED', reason: 'pack-not-installed', locLimit: spec.locLimit, loc: null, contract: null, controls: null, sarif: null, attestation: null, cyclonedx: null, crashes: 0, durationMs: Date.now() - start };
  }
  const audit = validatePackDirectory(packDir);
  const violations = [...audit.violations];
  if (audit.loc > spec.locLimit) violations.push(`${spec.id}: effective LOC ${audit.loc} exceeds Wave A ceiling ${spec.locLimit}`);
  if (!audit.ok || violations.length > 0) {
    return { id: spec.id, status: 'BLOCKED', reason: 'pack-contract-violation', locLimit: spec.locLimit, loc: audit.loc, contract: { ok: false, violations }, controls: null, sarif: null, attestation: null, cyclonedx: null, crashes: 0, durationMs: Date.now() - start };
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `gt-waveA-${spec.id}-`));
  try {
    const childTmp = path.join(workDir, 'tmp');
    fs.mkdirSync(childTmp, { recursive: true });
    const { vulnDir, cleanDir } = buildFixturesForPack(spec.id, workDir);
    const cyclonedx = verifyCycloneDx16(vulnDir, workDir, childTmp);
    if (!ctx.auditCliAvailable) {
      return {
        id: spec.id, status: cyclonedx.status === 'BLOCKED' ? 'BLOCKED' : 'NOT CHECKED',
        reason: cyclonedx.status === 'BLOCKED' ? 'cyclonedx-validation-failed' : 'gatetest-audit-cli-not-installed',
        locLimit: spec.locLimit, loc: audit.loc, contract: { ok: true, violations: [] },
        controls: { status: 'NOT CHECKED', positive: null, negative: null },
        sarif: { status: 'NOT CHECKED' }, attestation: { status: 'NOT CHECKED' }, cyclonedx, crashes: 0, durationMs: Date.now() - start,
      };
    }
    const kp = generateAttestationKeypair();
    const keyPath = path.join(workDir, 'ed25519.pem');
    fs.writeFileSync(keyPath, kp.privateKeyPem, { encoding: 'utf8', mode: 0o600 });
    const pos = runAuditCliCase({ auditCliPath: ctx.auditCliPath, packsDir: ctx.packsDir, packId: spec.id, fixtureDir: vulnDir, outDir: path.join(workDir, 'out-vuln'), keyPath, childTmp });
    const neg = runAuditCliCase({ auditCliPath: ctx.auditCliPath, packsDir: ctx.packsDir, packId: spec.id, fixtureDir: cleanDir, outDir: path.join(workDir, 'out-clean'), keyPath, childTmp });
    const crashes = (pos.crashed ? 1 : 0) + (neg.crashed ? 1 : 0);
    const posAttest = verifyDsseFile(pos.attestPath, kp.publicKeyPem, 'BLOCKED');
    const negAttest = verifyDsseFile(neg.attestPath, kp.publicKeyPem, 'PASSED');
    const sarifOk = Boolean(pos.sarif.ok && neg.sarif.ok);
    const attestOk = Boolean(posAttest.ok && negAttest.ok);
    const controlsOk = pos.verdict === 'BLOCKED' && neg.verdict === 'PASSED' && neg.blockingCount === 0;
    const passed = crashes === 0 && controlsOk && sarifOk && attestOk && cyclonedx.status !== 'BLOCKED';
    const failReasons = [];
    if (crashes > 0) failReasons.push(`crashes=${crashes}`);
    if (pos.verdict !== 'BLOCKED') failReasons.push(`positive-verdict=${pos.verdict}`);
    if (neg.verdict !== 'PASSED' || neg.blockingCount > 0) failReasons.push(`negative-verdict=${neg.verdict},fp=${neg.blockingCount}`);
    if (!sarifOk) failReasons.push('sarif-2.1.0-invalid');
    if (!attestOk) failReasons.push('dsse-ed25519-invalid');
    if (cyclonedx.status === 'BLOCKED') failReasons.push('cyclonedx-1.6-invalid');
    return {
      id: spec.id, status: passed ? 'PASSED' : 'BLOCKED', reason: passed ? null : failReasons.join('; '),
      locLimit: spec.locLimit, loc: audit.loc, contract: { ok: true, violations: [] },
      controls: {
        status: controlsOk ? 'PASSED' : 'BLOCKED',
        positive: { verdict: pos.verdict, blockingCount: pos.blockingCount, durationMs: pos.durationMs, error: pos.error },
        negative: { verdict: neg.verdict, blockingCount: neg.blockingCount, durationMs: neg.durationMs, error: neg.error },
      },
      sarif: { status: sarifOk ? 'PASSED' : 'BLOCKED', errors: [...pos.sarif.errors, ...neg.sarif.errors] },
      attestation: { status: attestOk ? 'PASSED' : 'BLOCKED', positive: posAttest, negative: negAttest },
      cyclonedx, crashes, durationMs: Date.now() - start,
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function verifyWaveARealworld(options = {}) {
  const start = Date.now();
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const packsDir = path.resolve(options.packsDir || path.join(repoRoot, 'packs'));
  const auditCliPath = path.resolve(options.auditCli || path.join(repoRoot, 'scripts', 'lib', 'first-party-audit-cli.js'));
  const auditCliAvailable = readRegularFileSafe(auditCliPath).ok;
  const contractAudit = auditPacksRoot(repoRoot, packsDir);
  const packs = WAVE_A_PACKS.map((spec) => verifySingleWaveAPack(spec, { repoRoot, packsDir, auditCliPath, auditCliAvailable }));
  const totalCrashes = packs.reduce((acc, p) => acc + (p.crashes || 0), 0);
  const waveAPacksVerified = Boolean(
    contractAudit.ok && contractAudit.coreIsolation.ok && totalCrashes === 0 && packs.length === WAVE_A_PACKS.length
    && packs.every((p) => (
      p.status === 'PASSED' && p.contract?.ok === true && p.controls?.status === 'PASSED'
      && p.controls.positive?.verdict === 'BLOCKED' && p.controls.negative?.verdict === 'PASSED' && p.controls.negative.blockingCount === 0
      && p.sarif?.status === 'PASSED' && p.attestation?.status === 'PASSED' && p.cyclonedx?.status !== 'BLOCKED'
    )),
  );
  const hasFailure = !contractAudit.ok || !contractAudit.coreIsolation.ok || totalCrashes > 0 || packs.some((p) => p.status === 'BLOCKED');
  return {
    schemaVersion: '1.0.0', generatedAt: new Date().toISOString(), ok: !hasFailure,
    status: waveAPacksVerified ? 'PASSED' : (hasFailure ? 'BLOCKED' : 'NOT CHECKED'),
    waveAPacksVerified, auditCliAvailable, packsDir, contractAudit, packs,
    summary: {
      totalWaveAPacks: WAVE_A_PACKS.length, passed: packs.filter((p) => p.status === 'PASSED').length,
      blocked: packs.filter((p) => p.status === 'BLOCKED').length, notChecked: packs.filter((p) => p.status === 'NOT CHECKED').length,
      crashes: totalCrashes, durationMs: Date.now() - start,
    },
  };
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`verify-waveA-realworld: ${err.message}\n`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write('Usage: verify-waveA-realworld.mjs [--packs-dir <dir>] [--out <path>] [--json] [--require-verified]\n');
    process.exit(0);
  }
  const report = verifyWaveARealworld(opts);
  if (opts.out) writeFileAtomic(path.resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`, 0o644);
  if (opts.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    process.stdout.write(`Wave A Real-World Pack Verification: ${report.status} (waveAPacksVerified=${report.waveAPacksVerified})\n`);
    process.stdout.write(`  Core isolation: ${report.contractAudit.coreIsolation.ok ? 'PASSED' : 'BLOCKED'} | Contract audit: ${report.contractAudit.ok ? 'PASSED' : 'BLOCKED'}\n`);
    for (const p of report.packs) process.stdout.write(`  - ${p.id}: ${p.status}${p.reason ? ` (${p.reason})` : ''} [loc=${p.loc ?? 'n/a'}/${p.locLimit}, ${p.durationMs}ms]\n`);
  }
  process.exit(!report.ok || (opts.requireVerified && !report.waveAPacksVerified) ? 1 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
