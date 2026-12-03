#!/usr/bin/env node
'use strict';

/**
 * Offline Multi-Platform SOC 2 Type II TSC Evidence Auditor CLI (`gatetest-soc2-audit`).
 *
 * Exit codes:
 *   0 — Zero exceptions and at least 1 criterion evidenced (EVIDENCED or PARTIAL),
 *       or DSSE envelope VERIFIED, or --help.
 *   1 — One or more EXCEPTION criteria (misconfiguration, failing check, expired
 *       policy, tampered SHA-256) or DSSE verification INVALID.
 *   2 — NOT CHECKED (empty directory with 0 evidenced criteria, unreadable/invalid
 *       input or CLI arguments, or missing --pubkey with --verify).
 */

const {
  auditSoc2, toSarif, verifySoc2Envelope, readRegularFileNoFollow, atomicWriteNoFollow, DISCLAIMER,
} = require('../src/core/soc2-audit');

const FORMATS = new Set(['json', 'md', 'sarif']);
const USAGE = [
  'Usage: gatetest-soc2-audit [--dir <path>] [--platform <name>] [--format json|md|sarif]',
  '         [--host-evidence <file|auto>] [--policy-manifest <file>] [--scan-json <file>]',
  '         [--sign-key <priv.pem>] [--verify <dsse.json> --pubkey <pub.pem>]',
  '         [--now <iso>] [--out <file>] [--md-out <file>] [--sarif <file>] [--json] [--help]',
  '',
  `${DISCLAIMER}`,
  'Exit codes: 0 clean/partial evidence, 1 exception or invalid DSSE, 2 NOT CHECKED / invalid args.',
].join('\n');

const VALUE_FLAGS = new Map([
  ['--dir', 'dir'],
  ['--platform', 'platform'],
  ['--format', 'format'],
  ['--host-evidence', 'hostEvidence'],
  ['--policy-manifest', 'policyManifest'],
  ['--scan-json', 'scanJson'],
  ['--sign-key', 'signKey'],
  ['--verify', 'verify'],
  ['--pubkey', 'pubkey'],
  ['--now', 'now'],
  ['--out', 'out'],
  ['--md-out', 'mdOut'],
  ['--sarif', 'sarif'],
]);

function parseArgs(argv) {
  const opts = {
    dir: null, platform: null, format: null, hostEvidence: null, policyManifest: null,
    scanJson: null, signKey: null, verify: null, pubkey: null, now: null,
    out: null, mdOut: null, sarif: null, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    if (raw === '--json') { opts.json = true; continue; }
    const eq = raw.indexOf('=');
    const flag = eq > 0 ? raw.slice(0, eq) : raw;
    if (!VALUE_FLAGS.has(flag)) return { error: `Unknown argument: ${raw}` };
    const val = eq > 0 ? raw.slice(eq + 1) : argv[++i];
    if (typeof val !== 'string' || !val || (eq < 0 && val.startsWith('--'))) {
      return { error: `Missing value for ${flag}` };
    }
    opts[VALUE_FLAGS.get(flag)] = val;
  }
  if (!opts.format) opts.format = opts.json ? 'json' : 'json';
  if (!FORMATS.has(opts.format)) return { error: `Unsupported --format "${opts.format}" (expected json|md|sarif)` };
  return opts;
}

function emitVerify(asJson, payload, text, isErr) {
  if (asJson) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else (isErr ? process.stderr : process.stdout).write(`${text}\n`);
}

function runVerify(opts) {
  const asJson = opts.json || opts.format === 'json';
  if (!opts.pubkey) {
    emitVerify(asJson, { verified: false, ok: false, status: 'not-checked', reason: '--pubkey is required with --verify' },
      '[gatetest-soc2-audit] NOT CHECKED: --pubkey is required with --verify', true);
    return 2;
  }
  const envFile = readRegularFileNoFollow(opts.verify);
  if (!envFile.ok) {
    emitVerify(asJson, { verified: false, ok: false, status: 'not-checked', reason: envFile.reason },
      `[gatetest-soc2-audit] NOT CHECKED: ${envFile.reason}`, true);
    return 2;
  }
  const pubFile = readRegularFileNoFollow(opts.pubkey, 64 * 1024);
  if (!pubFile.ok) {
    emitVerify(asJson, { verified: false, ok: false, status: 'not-checked', reason: pubFile.reason },
      `[gatetest-soc2-audit] NOT CHECKED: ${pubFile.reason}`, true);
    return 2;
  }
  let parsed;
  try { parsed = JSON.parse(envFile.content); } catch (err) {
    const r = { verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` };
    emitVerify(asJson, r, `[gatetest-soc2-audit] INVALID: ${r.reason}`, true);
    return 1;
  }
  const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
  const res = verifySoc2Envelope(envelope, pubFile.content);
  const tag = res.verified ? 'VERIFIED' : (res.status === 'not-checked' ? 'NOT CHECKED' : 'INVALID');
  emitVerify(asJson, res, `[gatetest-soc2-audit] ${tag}: ${res.reason}`, !res.verified);
  return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
}

function failNotChecked(asJson, reason) {
  if (asJson) process.stdout.write(`${JSON.stringify({ verdict: 'NOT CHECKED', exitCode: 2, reason }, null, 2)}\n`);
  else process.stderr.write(`[gatetest-soc2-audit] NOT CHECKED: ${reason}\n`);
  return 2;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { process.stderr.write(`[gatetest-soc2-audit] ${opts.error}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) return runVerify(opts);
  const targetDir = opts.dir || '.';
  const asJson = opts.format === 'json';
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyRes = readRegularFileNoFollow(opts.signKey, 64 * 1024);
    if (!keyRes.ok) return failNotChecked(asJson, `sign-key: ${keyRes.reason}`);
    privateKeyPem = keyRes.content;
  }
  let report;
  try {
    report = auditSoc2({
      dir: targetDir,
      platform: opts.platform,
      hostEvidence: opts.hostEvidence,
      policyManifest: opts.policyManifest,
      scanJson: opts.scanJson,
      privateKeyPem,
      now: opts.now,
    });
  } catch (err) {
    return failNotChecked(asJson, err && err.message ? err.message : String(err));
  }

  const jsonBody = `${JSON.stringify(report, null, 2)}\n`;
  const mdBody = report.markdown;
  const sarifBody = (opts.format === 'sarif' || opts.sarif) ? `${JSON.stringify(toSarif(report), null, 2)}\n` : null;
  const primaryBody = opts.format === 'md' ? mdBody : (opts.format === 'sarif' ? sarifBody : jsonBody);

  if (opts.out) {
    const w = atomicWriteNoFollow(opts.out, primaryBody);
    if (!w.ok) return failNotChecked(asJson, w.reason);
  }
  if (opts.mdOut) {
    const w = atomicWriteNoFollow(opts.mdOut, mdBody);
    if (!w.ok) return failNotChecked(asJson, w.reason);
  }
  if (opts.sarif) {
    const w = atomicWriteNoFollow(opts.sarif, sarifBody);
    if (!w.ok) return failNotChecked(asJson, w.reason);
  }
  process.stdout.write(primaryBody);
  return report.exitCode;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { main, parseArgs };
