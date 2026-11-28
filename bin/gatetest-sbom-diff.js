#!/usr/bin/env node
'use strict';

/** GateTest CycloneDX 1.6 SBOM/AIBOM & VEX Release Diff CLI (`gatetest-sbom-diff`). */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { diffCycloneDxFiles } = require('../src/core/sbom-vex-diff');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = [
  'Usage: gatetest-sbom-diff --base <base.cdx.json> --head <head.cdx.json> [options]',
  '  --base <path>       Baseline CycloneDX 1.6 JSON bundle (required)',
  '  --head <path>       Release CycloneDX 1.6 JSON bundle (required)',
  '  --allow-copyleft    Do not block on newly introduced strong-copyleft licenses',
  '  --sign-key <pem>    Sign an Ed25519 DSSE v1 attestation envelope',
  '  --out <path>        Write JSON diff output atomically (refuses symlinks)',
  '  --json              Emit machine-readable JSON to stdout',
  '  --help              Show this help message',
  '',
].join('\n');

function parseArgs(argv) {
  const opts = { blockCopyleft: true, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--allow-copyleft') { opts.blockCopyleft = false; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const key = eq !== -1 ? arg.slice(2, eq) : arg.slice(2);
      const val = eq !== -1 ? arg.slice(eq + 1) : (i + 1 < argv.length ? argv[++i] : '');
      if (key === 'base') opts.base = val;
      else if (key === 'head') opts.head = val;
      else if (key === 'sign-key') opts.signKey = val;
      else if (key === 'out') opts.out = val;
      else return { error: `Unknown flag "--${key}"` };
      continue;
    }
    return { error: `Unexpected positional argument "${arg}"` };
  }
  return opts;
}

function readKeyNoFollow(keyPath) {
  let fd = null;
  try {
    fd = fs.openSync(keyPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) return { ok: false, reason: 'not-a-regular-file' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : ((err && err.code) || 'read-error') };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

function writeOutAtomicNoFollow(outPath, payload) {
  const abs = path.resolve(outPath);
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-refused' };
    if (!st.isFile()) return { ok: false, reason: 'not-a-regular-file' };
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, reason: (err && err.code) || 'lstat-error' };
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, abs);
    return { ok: true };
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* error-ok: temp file cleanup */ }
    return { ok: false, reason: (err && err.code) || (err && err.message) || 'write-error' };
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) { process.stderr.write(`Error: ${parsed.error}\n${USAGE}`); process.exit(2); }
  if (parsed.help) { process.stdout.write(USAGE); process.exit(0); }
  if (!parsed.base || !parsed.head) { process.stderr.write(`Error: --base and --head are required\n${USAGE}`); process.exit(2); }
  let privateKeyPem = null;
  if (parsed.signKey) {
    const kr = readKeyNoFollow(parsed.signKey);
    if (!kr.ok) { process.stderr.write(`Error: cannot read --sign-key "${parsed.signKey}": ${kr.reason}\n`); process.exit(2); }
    privateKeyPem = kr.content;
  }
  let result;
  try { result = diffCycloneDxFiles(parsed.base, parsed.head, { blockCopyleft: parsed.blockCopyleft, privateKeyPem }); }
  catch (err) { process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`); process.exit(2); }
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (parsed.out) {
    const wr = writeOutAtomicNoFollow(parsed.out, serialized);
    if (!wr.ok) { process.stderr.write(`Error: refusing --out "${parsed.out}": ${wr.reason}\n`); process.exit(2); }
  }
  process.stdout.write(parsed.json ? serialized : result.markdownSummary);
  process.exit(result.exitCode);
}

main();
