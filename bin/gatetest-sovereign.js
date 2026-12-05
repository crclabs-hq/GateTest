#!/usr/bin/env node
'use strict';

/**
 * GateTest Sovereign Enterprise CLI (`gatetest-sovereign`).
 *
 * Turnkey, offline, zero-egress entrypoint for CycloneDX 1.6 AIBOM generation,
 * IDE extension malware/provenance auditing, PHP/WordPress AST security
 * proving, SHA-pinned cross-VCS CI attestation templates, offline Ed25519
 * merge attestation verification, and sovereign air-gap posture reporting.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { generateAibom, summarizeAibom } = require('../src/core/aibom-cyclonedx');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');
const {
  createTrustBundle,
  rotateTrustBundle,
  revokeTrustKey,
  verifyWithTrustBundle,
} = require('../src/core/trust-bundle');
const { enforceAirgapPolicy } = require('../src/core/sovereign-appliance');
const { auditIdeExtensionDir } = require('../src/core/ide-extension-audit');
const { TEMPLATE_CATALOG, readSovereignTemplate } = require('../src/core/sovereign-ci-templates');
const { analyzePhpWordPress } = require('../src/core/ast-php');
const { WALK_EXCLUDES } = require('../src/core/walk-excludes');
const { runSovereignGate } = require('../src/core/sovereign-gate');
const { calibrateSovereignProvers } = require('../src/core/sovereign-calibration');
const {
  runSovereignSubcommand,
  listSovereignSubcommands,
} = require('../src/core/sovereign-cli-commands');
const {
  runComplianceSubcommand,
  listComplianceSubcommands,
} = require('../src/core/sovereign-compliance-cli');

const SKIP_DIRS = new Set(WALK_EXCLUDES);
const MAX_PHP_BYTES = 1024 * 1024;
const MAX_PHP_FILES = 2000;
const EXTENDED_CMDS = listSovereignSubcommands();
const COMPLIANCE_CMDS = listComplianceSubcommands();
const EXTENDED_SET = new Set(EXTENDED_CMDS.map((c) => c.name));
const COMPLIANCE_SET = new Set(COMPLIANCE_CMDS.map((c) => c.name));

const USAGE = [
  'GateTest Sovereign Enterprise CLI (offline, zero-egress)',
  '',
  'Usage:',
  '  gatetest-sovereign gate --dir <path> [--invariants <pack.js>] [--aibom-out <file>] [--sarif-out <file>] [--attest-out <file>] [--key <priv.pem>] [--repo <name>] [--commit <sha>] [--branch <name>] [--strict-ledger-only]',
  '  gatetest-sovereign calibrate [--real-corpus <dir>] [--out <file>]',
  '  gatetest-sovereign aibom [--dir <path>] [--out <file>]',
  '  gatetest-sovereign audit-ide --dir <extensions-dir>',
  '  gatetest-sovereign audit-php --dir <dir-or-file>',
  '  gatetest-sovereign init-ci --vcs <github-actions|gitlab|forgejo> [--dir <repo-dir>] [--dry-run]',
  '  gatetest-sovereign keygen --out-dir <dir> [--label <name>]',
  '  gatetest-sovereign rotate-key --bundle <trust-bundle.json> --out-dir <dir> [--revoke-previous] [--reason <text>] [--label <name>]',
  '  gatetest-sovereign revoke-key --bundle <trust-bundle.json> --key-id <id> --reason <text>',
  '  gatetest-sovereign verify-attestation --file <attestation.json> (--pubkey <pub.pem> | --trust-bundle <bundle.json>) [--commit <sha>] [--verdict <PASSED|BLOCKED|NOT_CHECKED>]',
  '  gatetest-sovereign status',
  '  gatetest-sovereign --help',
  '',
  `Extended Sovereign Subcommands (${EXTENDED_CMDS.length}):`,
  ...EXTENDED_CMDS.map((c) => `  gatetest-sovereign ${c.name.padEnd(16)} ${c.summary}`),
  '',
  `Compliance & SecOps Subcommands (${COMPLIANCE_CMDS.length}):`,
  ...COMPLIANCE_CMDS.map((c) => `  gatetest-sovereign ${c.name.padEnd(16)} ${c.summary}`),
  '',
  'Run "gatetest-sovereign <subcommand> --help" for subcommand-specific options.',
  '',
].join('\n');

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') { flags.dryRun = true; continue; }
    if (arg === '--revoke-previous') { flags['revoke-previous'] = true; continue; }
    if (arg === '--strict-ledger-only') { flags['strict-ledger-only'] = true; continue; }
    if (arg === '--help' || arg === '-h') { flags.help = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[arg.slice(2)] = argv[i + 1];
        i += 1;
      } else {
        flags[arg.slice(2)] = true;
      }
    }
  }
  return flags;
}

function writeJson(obj) {
  process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
}

function writeFileAtomic(filePath, content, mode = 0o644) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, abs);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (cleanupErr) {
      process.stderr.write(`Warning: failed to remove temp file "${tmp}": ${cleanupErr.message}\n`);
    }
    throw err;
  }
  return abs;
}

function walkPhpFiles(rootDir, notChecked) {
  const out = [];
  const queue = [rootDir];
  while (queue.length > 0 && out.length < MAX_PHP_FILES) {
    const dir = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      notChecked.push({ path: path.relative(rootDir, dir) || '.', reason: `readdir failed: ${err.code || err.message}` });
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= MAX_PHP_FILES) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) queue.push(full);
      } else if (ent.isFile() && path.extname(ent.name).toLowerCase() === '.php') {
        out.push(full);
      }
    }
  }
  return out;
}

function cmdAibom(flags) {
  const dir = path.resolve(typeof flags.dir === 'string' ? flags.dir : process.cwd());
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    process.stderr.write(`Error: --dir "${dir}" is not an accessible directory\n`);
    return 1;
  }
  const bom = generateAibom(dir);
  if (typeof flags.out === 'string' && flags.out.trim()) {
    const outPath = path.resolve(flags.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(bom, null, 2)}\n`, 'utf8');
    writeJson({ ok: true, out: outPath, summary: summarizeAibom(bom) });
  } else {
    writeJson(bom);
  }
  return 0;
}

function cmdAuditIde(flags) {
  if (typeof flags.dir !== 'string' || !flags.dir.trim()) {
    process.stderr.write('Error: audit-ide requires --dir <extensions-dir>\n');
    return 1;
  }
  const result = auditIdeExtensionDir(path.resolve(flags.dir));
  writeJson(result);
  return result.ok ? 0 : 1;
}

function cmdAuditPhp(flags) {
  if (typeof flags.dir !== 'string' || !flags.dir.trim()) {
    process.stderr.write('Error: audit-php requires --dir <dir-or-file>\n');
    return 1;
  }
  const target = path.resolve(flags.dir);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (err) {
    process.stderr.write(`Error: cannot access "${target}": ${err.code || err.message}\n`);
    return 1;
  }
  const notChecked = [];
  const findings = [];
  const files = stat.isDirectory() ? walkPhpFiles(target, notChecked) : [target];
  const baseDir = stat.isDirectory() ? target : path.dirname(target);
  let filesScanned = 0;

  for (const full of files) {
    const rel = path.relative(baseDir, full).split(path.sep).join('/');
    let fstat;
    try {
      fstat = fs.statSync(full);
    } catch (err) {
      notChecked.push({ path: rel, reason: `stat failed: ${err.code || err.message}` });
      continue;
    }
    if (fstat.size > MAX_PHP_BYTES) {
      notChecked.push({ path: rel, reason: `exceeds ${MAX_PHP_BYTES} byte cap (${fstat.size} bytes)` });
      continue;
    }
    let src;
    try {
      src = fs.readFileSync(full, 'utf8');
    } catch (err) {
      notChecked.push({ path: rel, reason: `read failed: ${err.code || err.message}` });
      continue;
    }
    filesScanned += 1;
    const res = analyzePhpWordPress(src, rel);
    for (const f of res.findings) findings.push({ file: rel, ...f });
  }

  const ok = findings.length === 0 && notChecked.length === 0;
  const status = findings.length > 0 ? 'blocked' : (notChecked.length > 0 ? 'not-checked' : 'clean');
  writeJson({ ok, status, filesScanned, findings, notChecked });
  return ok ? 0 : 1;
}

function cmdInitCi(flags) {
  const vcs = typeof flags.vcs === 'string' ? flags.vcs.trim() : '';
  const supported = Object.keys(TEMPLATE_CATALOG);
  if (!vcs || !TEMPLATE_CATALOG[vcs]) {
    process.stderr.write(`Error: init-ci requires --vcs <${supported.join('|')}>\n`);
    return 1;
  }
  const tpl = readSovereignTemplate(vcs);
  const repoDir = path.resolve(typeof flags.dir === 'string' ? flags.dir : process.cwd());
  const targetPath = path.join(repoDir, tpl.installPath);
  if (flags.dryRun) {
    writeJson({ ok: true, dryRun: true, vcs: tpl.id, installPath: tpl.installPath, targetPath, content: tpl.content });
    return 0;
  }
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, tpl.content, 'utf8');
  writeJson({ ok: true, written: true, vcs: tpl.id, installPath: tpl.installPath, targetPath });
  return 0;
}

function cmdKeygen(flags) {
  if (typeof flags['out-dir'] !== 'string' || !flags['out-dir'].trim()) {
    process.stderr.write('Error: keygen requires --out-dir <dir>\n');
    return 1;
  }
  const outDir = path.resolve(flags['out-dir'].trim());
  const label = typeof flags.label === 'string' && flags.label.trim() ? flags.label.trim() : undefined;
  try {
    const kp = generateAttestationKeypair();
    const bundle = createTrustBundle(kp, { label });
    const privateKeyPath = writeFileAtomic(path.join(outDir, 'attestation_ed25519.pem'), kp.privateKeyPem, 0o600);
    const publicKeyPath = writeFileAtomic(path.join(outDir, 'attestation_ed25519.pub.pem'), kp.publicKeyPem, 0o644);
    const trustBundlePath = writeFileAtomic(
      path.join(outDir, 'trust-bundle.json'),
      `${JSON.stringify(bundle, null, 2)}\n`,
      0o644,
    );
    writeJson({ ok: true, keyId: kp.keyId, privateKeyPath, publicKeyPath, trustBundlePath });
    return 0;
  } catch (err) {
    writeJson({ ok: false, error: `keygen failed: ${err.message}` });
    return 1;
  }
}

function cmdRotateKey(flags) {
  if (typeof flags.bundle !== 'string' || !flags.bundle.trim() || typeof flags['out-dir'] !== 'string' || !flags['out-dir'].trim()) {
    process.stderr.write('Error: rotate-key requires --bundle <trust-bundle.json> --out-dir <dir>\n');
    return 1;
  }
  const bundlePath = path.resolve(flags.bundle.trim());
  const outDir = path.resolve(flags['out-dir'].trim());
  try {
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    const previousKeys = Array.isArray(bundle.keys)
      ? bundle.keys.filter((k) => k && k.status === 'active').map((k) => k.keyId)
      : [];
    const kp = generateAttestationKeypair();
    const updated = rotateTrustBundle(bundle, kp, {
      revokePrevious: flags['revoke-previous'] === true,
      reason: typeof flags.reason === 'string' && flags.reason.trim() ? flags.reason.trim() : undefined,
      label: typeof flags.label === 'string' && flags.label.trim() ? flags.label.trim() : undefined,
    });
    const shortId = kp.keyId.slice(0, 12);
    const privateKeyPath = writeFileAtomic(path.join(outDir, `attestation_ed25519_${shortId}.pem`), kp.privateKeyPem, 0o600);
    const publicKeyPath = writeFileAtomic(path.join(outDir, `attestation_ed25519_${shortId}.pub.pem`), kp.publicKeyPem, 0o644);
    const trustBundlePath = writeFileAtomic(bundlePath, `${JSON.stringify(updated, null, 2)}\n`, 0o644);
    writeJson({
      ok: true,
      newKeyId: kp.keyId,
      previousKeys,
      privateKeyPath,
      publicKeyPath,
      trustBundlePath,
    });
    return 0;
  } catch (err) {
    writeJson({ ok: false, error: `rotate-key failed: ${err.message}` });
    return 1;
  }
}

function cmdRevokeKey(flags) {
  if (
    typeof flags.bundle !== 'string' || !flags.bundle.trim()
    || typeof flags['key-id'] !== 'string' || !flags['key-id'].trim()
    || typeof flags.reason !== 'string' || !flags.reason.trim()
  ) {
    process.stderr.write('Error: revoke-key requires --bundle <trust-bundle.json> --key-id <id> --reason <text>\n');
    return 1;
  }
  const bundlePath = path.resolve(flags.bundle.trim());
  const keyId = flags['key-id'].trim();
  const reason = flags.reason.trim();
  try {
    const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
    const updated = revokeTrustKey(bundle, keyId, reason);
    const trustBundlePath = writeFileAtomic(bundlePath, `${JSON.stringify(updated, null, 2)}\n`, 0o644);
    writeJson({ ok: true, revokedKeyId: keyId, reason, trustBundlePath });
    return 0;
  } catch (err) {
    writeJson({ ok: false, error: `revoke-key failed: ${err.message}` });
    return 1;
  }
}

function cmdVerifyAttestation(flags) {
  const hasFile = typeof flags.file === 'string' && flags.file.trim().length > 0;
  const hasPubkey = typeof flags.pubkey === 'string' && flags.pubkey.trim().length > 0;
  const hasBundle = typeof flags['trust-bundle'] === 'string' && flags['trust-bundle'].trim().length > 0;
  if (!hasFile || (!hasPubkey && !hasBundle)) {
    process.stderr.write('Error: verify-attestation requires --file <attestation.json> and either --pubkey <pub.pem> or --trust-bundle <bundle.json>\n');
    return 1;
  }
  if (hasPubkey && hasBundle) {
    process.stderr.write('Error: specify either --pubkey or --trust-bundle, not both\n');
    return 1;
  }
  const expected = {};
  if (typeof flags.commit === 'string' && flags.commit.trim()) expected.commitSha = flags.commit.trim();
  if (typeof flags.verdict === 'string' && flags.verdict.trim()) expected.requireVerdict = flags.verdict.trim();
  if (typeof flags.repo === 'string' && flags.repo.trim()) expected.repo = flags.repo.trim();

  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(path.resolve(flags.file), 'utf8'));
  } catch (err) {
    writeJson({ ok: false, status: 'invalid', reason: `Failed to read attestation: ${err.message}` });
    return 1;
  }

  let result;
  if (hasBundle) {
    let bundle;
    try {
      bundle = JSON.parse(fs.readFileSync(path.resolve(flags['trust-bundle']), 'utf8'));
    } catch (err) {
      writeJson({ ok: false, status: 'invalid', reason: `Failed to read trust bundle: ${err.message}` });
      return 1;
    }
    result = verifyWithTrustBundle(receipt, bundle, expected);
  } else {
    let pubPem;
    try {
      pubPem = fs.readFileSync(path.resolve(flags.pubkey), 'utf8');
    } catch (err) {
      writeJson({ ok: false, status: 'invalid', reason: `Failed to read public key: ${err.message}` });
      return 1;
    }
    result = verifyMergeAttestation(receipt, pubPem, expected);
  }
  writeJson(result);
  return result.ok ? 0 : 1;
}

function cmdStatus() {
  const policy = enforceAirgapPolicy();
  const posture = {
    ok: policy.ok,
    status: policy.ok ? 'compliant' : 'non-compliant',
    profile: policy.profile,
    violations: policy.violations,
  };
  writeJson(posture);
  return policy.ok ? 0 : 1;
}

function strFlag(flags, key) {
  return typeof flags[key] === 'string' && flags[key].trim() ? flags[key].trim() : undefined;
}

function cmdGate(flags) {
  const dir = strFlag(flags, 'dir');
  if (!dir) {
    process.stderr.write('Error: gate requires --dir <path>\n');
    return 2;
  }
  let keyPem;
  const keyFile = strFlag(flags, 'key');
  if (keyFile) {
    try {
      keyPem = fs.readFileSync(path.resolve(keyFile), 'utf8');
    } catch (err) {
      writeJson({ ok: false, verdict: 'NOT_CHECKED', error: `Failed to read --key "${keyFile}": ${err.message}` });
      return 2;
    }
  }
  const report = runSovereignGate({
    dir,
    invariantsPath: strFlag(flags, 'invariants'),
    allowVerifiedProvers: false, // calibration never blocks; ledger standing only
    keyPem,
    repo: strFlag(flags, 'repo'),
    commitSha: strFlag(flags, 'commit'),
    branch: strFlag(flags, 'branch'),
    aibomOut: strFlag(flags, 'aibom-out'),
    sarifOut: strFlag(flags, 'sarif-out'),
    attestOut: strFlag(flags, 'attest-out'),
  });
  writeJson({
    ok: report.verdict === 'PASSED',
    ...report,
    attestation: report.attestation ? { signed: true, keyid: report.attestation.signatures[0].keyid } : null,
  });
  return report.exitCode;
}

function cmdCalibrate(flags) {
  const report = calibrateSovereignProvers({ realCorpusDir: strFlag(flags, 'real-corpus') });
  const outFile = strFlag(flags, 'out');
  const allMet = report.totalRulesCalibrated > 0 && report.provenReadyCount === report.totalRulesCalibrated;
  const output = { ok: allMet, ...report };
  if (outFile) output.out = writeFileAtomic(outFile, `${JSON.stringify(report, null, 2)}\n`, 0o644);
  writeJson(output);
  return allMet ? 0 : 1;
}

function emitDelegated(res) {
  if (res && res.stdout) process.stdout.write(res.stdout);
  if (res && res.stderr) process.stderr.write(res.stderr);
  return res && typeof res.exitCode === 'number' ? res.exitCode : 2;
}

function runSovereignCli(argv) {
  const [cmd, ...rest] = Array.isArray(argv) ? argv : [];
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  if (EXTENDED_SET.has(cmd)) {
    return emitDelegated(runSovereignSubcommand([cmd, ...rest]));
  }
  if (COMPLIANCE_SET.has(cmd)) {
    return emitDelegated(runComplianceSubcommand([cmd, ...rest]));
  }
  const flags = parseFlags(rest);
  if (flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  switch (cmd) {
    case 'gate': return cmdGate(flags);
    case 'calibrate': return cmdCalibrate(flags);
    case 'aibom': return cmdAibom(flags);
    case 'audit-ide': return cmdAuditIde(flags);
    case 'audit-php': return cmdAuditPhp(flags);
    case 'init-ci': return cmdInitCi(flags);
    case 'keygen': return cmdKeygen(flags);
    case 'rotate-key': return cmdRotateKey(flags);
    case 'revoke-key': return cmdRevokeKey(flags);
    case 'verify-attestation': return cmdVerifyAttestation(flags);
    case 'status': return cmdStatus();
    default:
      process.stderr.write(`Error: unknown subcommand "${cmd}"\n\n${USAGE}`);
      return 1;
  }
}

if (require.main === module) {
  process.exitCode = runSovereignCli(process.argv.slice(2));
}

module.exports = { runSovereignCli };
