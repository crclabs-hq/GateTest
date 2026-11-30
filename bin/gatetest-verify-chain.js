#!/usr/bin/env node
'use strict';

/**
 * GateTest Offline Sovereign Evidence Chain & M-of-N Quorum Verifier CLI.
 * Exit codes: 0 = PASSED, 1 = BLOCKED, 2 = NOT CHECKED / invalid CLI usage.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_MAX_FILE_BYTES, readRegularFileAtomic, verifyEvidenceDirectory } = require('../src/core/evidence-chain-verifier');

const USAGE = [
  'GateTest Sovereign Evidence Chain Verifier (offline, zero-egress)',
  'Usage: gatetest-verify-chain (--dir <path> | --envelope <path>...) (--pubkey <pem>... | --keyring <json>...)',
  '       [--revoked <keyId[,keyId]>] [--quorum <N>] [--strict] [--root <dir>] [--now <iso8601>] [--json] [--out <path>] [--help]',
  'Exit codes: 0 = PASSED, 1 = BLOCKED, 2 = NOT CHECKED / invalid usage',
  '',
].join('\n');

function parseCliArgs(argv) {
  const opts = { dir: null, envelopes: [], pubkeys: [], keyrings: [], revoked: [], quorum: 1, strict: false, root: null, now: null, json: false, out: null, help: false };
  const take = (flag, i) => {
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`Flag "${flag}" requires a value`);
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--dir') { opts.dir = take(arg, i); i += 1; continue; }
    if (arg === '--envelope') { opts.envelopes.push(take(arg, i)); i += 1; continue; }
    if (arg === '--pubkey') { opts.pubkeys.push(take(arg, i)); i += 1; continue; }
    if (arg === '--keyring') { opts.keyrings.push(take(arg, i)); i += 1; continue; }
    if (arg === '--revoked') {
      for (const id of take(arg, i).split(',')) { if (id.trim()) opts.revoked.push(id.trim()); }
      i += 1; continue;
    }
    if (arg === '--quorum') {
      const raw = take(arg, i);
      i += 1;
      if (!/^[1-9]\d*$/.test(raw)) throw new Error(`Invalid --quorum value "${raw}"; expected positive integer`);
      opts.quorum = Number.parseInt(raw, 10);
      continue;
    }
    if (arg === '--root') { opts.root = take(arg, i); i += 1; continue; }
    if (arg === '--now') { opts.now = take(arg, i); i += 1; continue; }
    if (arg === '--out') { opts.out = take(arg, i); i += 1; continue; }
    throw new Error(`Unknown argument "${arg}"`);
  }
  return opts;
}

function writeJsonAtomic(outPath, payload) {
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(tmp, openFlags, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, abs);
  } catch (err) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* error-ok: descriptor cleanup */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* error-ok: temp file cleanup */ }
    throw err;
  }
  return abs;
}

function loadTrustedInputs(opts) {
  const trustedKeys = [];
  const revokedKeyIds = [...opts.revoked];
  for (const pubPath of opts.pubkeys) {
    const readRes = readRegularFileAtomic(path.resolve(pubPath), DEFAULT_MAX_FILE_BYTES);
    if (!readRes.ok) return { ok: false, reason: `Cannot read --pubkey "${pubPath}": ${readRes.reason}` };
    trustedKeys.push({ publicKeyPem: readRes.buffer.toString('utf8'), label: path.basename(pubPath) });
  }
  for (const krPath of opts.keyrings) {
    const readRes = readRegularFileAtomic(path.resolve(krPath), DEFAULT_MAX_FILE_BYTES);
    if (!readRes.ok) return { ok: false, reason: `Cannot read --keyring "${krPath}": ${readRes.reason}` };
    let parsed;
    try {
      parsed = JSON.parse(readRes.buffer.toString('utf8'));
    } catch (err) {
      return { ok: false, reason: `Invalid JSON in --keyring "${krPath}": ${err.message}` };
    }
    const entries = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.trustedKeys) ? parsed.trustedKeys : (Array.isArray(parsed && parsed.keys) ? parsed.keys : null));
    if (!entries) return { ok: false, reason: `Keyring "${krPath}" must be an array or object with keys/trustedKeys` };
    trustedKeys.push(...entries);
    if (parsed && Array.isArray(parsed.revokedKeyIds)) revokedKeyIds.push(...parsed.revokedKeyIds);
  }
  return { ok: true, trustedKeys, revokedKeyIds };
}

function formatHumanReport(report) {
  const lines = [
    `GateTest Evidence Chain Verification: ${report.verdict}`,
    `Summary: ${report.summary}`,
    `Envelopes: ${report.counts.envelopesVerified}/${report.counts.envelopesFound} verified (${report.counts.envelopesBlocked} blocked)`,
    `Subjects: ${report.counts.subjectsVerified} verified (${report.counts.subjectsBlocked} blocked)`,
  ];
  if (report.issues.length > 0) {
    lines.push('Issues:');
    for (const issue of report.issues) {
      lines.push(`  - (${issue.code}) ${issue.envelope ? `[${issue.envelope}] ` : ''}${issue.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (!opts.dir && opts.envelopes.length === 0) {
    process.stderr.write(`Error: Specify --dir <path> or at least one --envelope <path>\n${USAGE}`);
    return 2;
  }
  const keyInputs = loadTrustedInputs(opts);
  if (!keyInputs.ok) {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ verdict: 'NOT CHECKED', ok: false, summary: `NOT CHECKED: ${keyInputs.reason}`, issues: [{ code: 'keyring-unreadable', message: keyInputs.reason }] }, null, 2)}\n`);
    } else {
      process.stderr.write(`NOT CHECKED: ${keyInputs.reason}\n`);
    }
    return 2;
  }

  const report = verifyEvidenceDirectory({
    dir: opts.dir,
    envelopePaths: opts.envelopes,
    rootDir: opts.root,
    trustedKeys: keyInputs.trustedKeys,
    revokedKeyIds: keyInputs.revokedKeyIds,
    quorum: opts.quorum,
    forbidUnattestedFiles: opts.strict,
    nowIso: opts.now || undefined,
  });

  if (opts.out) {
    try { writeJsonAtomic(opts.out, report); } catch (err) {
      process.stderr.write(`Error writing --out "${opts.out}": ${err.message}\n`);
      return 2;
    }
  }
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatHumanReport(report));
  return report.verdict === 'PASSED' ? 0 : (report.verdict === 'BLOCKED' ? 1 : 2);
}

if (require.main === module) process.exitCode = main();

module.exports = { main, parseCliArgs, formatHumanReport };
