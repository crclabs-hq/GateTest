#!/usr/bin/env node
'use strict';

/** GateTest Offline Air-Gap SBOM + Local Advisory/KEV/EPSS Catalog & VEX Triage CLI. */
const { readRegularFileSafe, writeFileAtomic, triageOfflineKev, renderMarkdown, signTriageReport, verifyTriageEnvelope } = require('../src/core/offline-kev-triage');
const { canonicalJson } = require('../src/core/report-provenance');

const USAGE = [
  'GateTest Offline KEV / EPSS / VEX Triage Engine (zero-egress)',
  'Usage: gatetest-kev-triage --sbom <path> --catalog <path> [--vex <path>] [--now <iso>] [--max-catalog-age-days <n>]',
  '       [--sign-key <pem>] [--out <path>] [--envelope-out <path>] [--json] [--markdown]',
  '       gatetest-kev-triage --verify-envelope <path> --verify-pub <pem> [--json] [--help]',
  'Catalog schema (--catalog JSON): { "generated_at": "<ISO timestamp>", "advisories": [ { "id": "<string>", "package": "<name>",',
  '  "affected_versions": ["<range>", ...] (array of strings, e.g. ">=1.0.0 <1.4.0", "<2.1.0", "1.2.0", "*"),',
  '  "severity": "critical|high|medium|low", "kev": <bool>, "epss": <0..1>, "fix_version": "<string>" } ] }.',
  'A malformed advisory (missing id/package, or affected_versions not a non-empty array of strings) makes the run NOT CHECKED, naming it.',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/invalid-signature, 2=NOT CHECKED/usage/IO/symlink', '',
].join('\n');

const VALUE_FLAGS = { '--sbom': 'sbom', '--catalog': 'catalog', '--vex': 'vex', '--now': 'now', '--max-catalog-age-days': 'maxCatalogAgeDays', '--sign-key': 'signKey', '--out': 'out', '--envelope-out': 'envelopeOut', '--verify-envelope': 'verifyEnvelope', '--verify-pub': 'verifyPub' };

function parseArgs(argv) {
  const opts = { json: false, markdown: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--markdown') opts.markdown = true;
    else if (VALUE_FLAGS[arg]) {
      const val = argv[++i];
      if (typeof val !== 'string' || !val.trim() || val.startsWith('--')) throw new Error(`Option ${arg} requires a value`);
      opts[VALUE_FLAGS[arg]] = val.trim();
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function runVerifyMode(opts) {
  if (!opts.verifyPub) { process.stderr.write(`Error: --verify-pub <pem> is required\n${USAGE}`); return 2; }
  const envRead = readRegularFileSafe(opts.verifyEnvelope);
  if (!envRead.ok) { process.stderr.write(`NOT CHECKED: ${envRead.reason}\n`); return 2; }
  const pubRead = readRegularFileSafe(opts.verifyPub);
  if (!pubRead.ok) { process.stderr.write(`NOT CHECKED: ${pubRead.reason}\n`); return 2; }
  let parsed;
  try { parsed = JSON.parse(envRead.buffer.toString('utf8')); } catch (err) { process.stderr.write(`NOT CHECKED: invalid envelope JSON: ${err.message}\n`); return 2; }
  const res = verifyTriageEnvelope(parsed && typeof parsed === 'object' && !parsed.payloadType && parsed.dsse ? parsed.dsse : parsed, pubRead.buffer.toString('utf8'));
  process.stdout.write(opts.json ? `${canonicalJson({ ok: res.ok, verified: res.verified, verdict: res.verdict || null, keyId: res.keyId || null, reason: res.reason || 'verified' })}\n` : (res.ok ? `VERIFIED: ${res.verdict} (keyId=${res.keyId})\n` : `INVALID: ${res.reason}\n`));
  return res.ok ? 0 : 1;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.verifyEnvelope) return runVerifyMode(opts);
  if (!opts.sbom || !opts.catalog) { process.stderr.write(`Error: --sbom and --catalog are required\n${USAGE}`); return 2; }
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyRes = readRegularFileSafe(opts.signKey);
    if (!keyRes.ok) { process.stderr.write(`NOT CHECKED: ${keyRes.reason}\n`); return 2; }
    privateKeyPem = keyRes.buffer.toString('utf8');
  }
  const report = triageOfflineKev({ sbom: opts.sbom, catalog: opts.catalog, vex: opts.vex, now: opts.now, maxCatalogAgeDays: opts.maxCatalogAgeDays !== undefined ? Number(opts.maxCatalogAgeDays) : undefined });
  let dsse = null; let outputObj = report;
  if (privateKeyPem) {
    try { dsse = signTriageReport(report, privateKeyPem); outputObj = { ...report, dsse }; } catch (err) { process.stderr.write(`Error signing report: ${err.message}\n`); return 2; }
  }
  try {
    if (opts.out) writeFileAtomic(opts.out, `${canonicalJson(outputObj)}\n`);
    if (opts.envelopeOut && dsse) writeFileAtomic(opts.envelopeOut, `${canonicalJson(dsse)}\n`);
  } catch (err) { process.stderr.write(`Error writing output: ${err.message}\n`); return 2; }
  process.stdout.write(opts.json && !opts.markdown ? `${canonicalJson(outputObj)}\n` : renderMarkdown(report));
  return report.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
