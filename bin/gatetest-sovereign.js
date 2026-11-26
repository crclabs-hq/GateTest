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

const fs = require('node:fs');
const path = require('node:path');
const { generateAibom, summarizeAibom } = require('../src/core/aibom-cyclonedx');
const { verifyMergeAttestation } = require('../src/core/merge-attestation');
const { enforceAirgapPolicy } = require('../src/core/sovereign-appliance');
const { auditIdeExtensionDir } = require('../src/core/ide-extension-audit');
const { TEMPLATE_CATALOG, readSovereignTemplate } = require('../src/core/sovereign-ci-templates');
const { analyzePhpWordPress } = require('../src/core/ast-php');
const { WALK_EXCLUDES } = require('../src/core/walk-excludes');

const SKIP_DIRS = new Set(WALK_EXCLUDES);
const MAX_PHP_BYTES = 1024 * 1024;
const MAX_PHP_FILES = 2000;

const USAGE = [
  'GateTest Sovereign Enterprise CLI (offline, zero-egress)',
  '',
  'Usage:',
  '  gatetest-sovereign aibom [--dir <path>] [--out <file>]',
  '  gatetest-sovereign audit-ide --dir <extensions-dir>',
  '  gatetest-sovereign audit-php --dir <dir-or-file>',
  '  gatetest-sovereign init-ci --vcs <github-actions|gitlab|forgejo> [--dir <repo-dir>] [--dry-run]',
  '  gatetest-sovereign verify-attestation --file <attestation.json> --pubkey <pub.pem> [--commit <sha>] [--verdict <PASSED|BLOCKED|NOT_CHECKED>]',
  '  gatetest-sovereign status',
  '  gatetest-sovereign --help',
  '',
].join('\n');

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') { flags.dryRun = true; continue; }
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

function cmdVerifyAttestation(flags) {
  if (typeof flags.file !== 'string' || !flags.file.trim() || typeof flags.pubkey !== 'string' || !flags.pubkey.trim()) {
    process.stderr.write('Error: verify-attestation requires --file <attestation.json> --pubkey <pub.pem>\n');
    return 1;
  }
  let receipt;
  let pubPem;
  try {
    receipt = JSON.parse(fs.readFileSync(path.resolve(flags.file), 'utf8'));
    pubPem = fs.readFileSync(path.resolve(flags.pubkey), 'utf8');
  } catch (err) {
    writeJson({ ok: false, status: 'invalid', reason: `Failed to read attestation or public key: ${err.message}` });
    return 1;
  }
  const expected = {};
  if (typeof flags.commit === 'string' && flags.commit.trim()) expected.commitSha = flags.commit.trim();
  if (typeof flags.verdict === 'string' && flags.verdict.trim()) expected.requireVerdict = flags.verdict.trim();
  const result = verifyMergeAttestation(receipt, pubPem, expected);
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

function runSovereignCli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  const flags = parseFlags(rest);
  if (flags.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  switch (cmd) {
    case 'aibom': return cmdAibom(flags);
    case 'audit-ide': return cmdAuditIde(flags);
    case 'audit-php': return cmdAuditPhp(flags);
    case 'init-ci': return cmdInitCi(flags);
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
