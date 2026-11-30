#!/usr/bin/env node
'use strict';

/** GateTest Sovereign Posture Drift, Regression & Remediation-SLA Tracker CLI (zero-egress). */
const { canonicalJson } = require('../src/core/report-provenance');
const { readRegularFileNoFollow, writeFileAtomicNoFollow, trackPostureDrift, renderDriftMarkdown, signDriftReport, verifyDriftEnvelope } = require('../src/core/posture-drift-tracker');

const USAGE = [
  'GateTest Sovereign Posture Drift, Regression & Remediation-SLA Tracker (zero-egress)',
  'Usage: gatetest-drift-tracker (--baseline <f> --current <f> | --history-dir <d>) [--verify-pub <pem>] [--sign-key <pem>] [--max-blocker-age-days <n>] [--max-advisory-age-days <n>] [--now <iso>] [--out <p>] [--envelope-out <p>] [--md] [--json]',
  '       gatetest-drift-tracker --verify-envelope <file.dsse.json> --verify-pub <pem> [--json]',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/invalid sig, 2=NOT CHECKED/usage/IO/symlink', '',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--baseline': 'baseline', '--current': 'current', '--history-dir': 'historyDir', '--verify-pub': 'verifyPub', '--verify-envelope': 'verifyEnvelope', '--sign-key': 'signKey', '--max-blocker-age-days': 'maxBlockerAgeDays', '--max-advisory-age-days': 'maxAdvisoryAgeDays', '--now': 'now', '--out': 'out', '--envelope-out': 'envelopeOut' });

function parseArgs(argv) {
  const opts = { md: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--md' || arg === '--markdown') { opts.md = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const field = VALUE_FLAGS[flag];
    if (!field) throw new Error(`Unknown option: ${arg}`);
    const val = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (typeof val !== 'string' || !val.trim() || (eq === -1 && val.startsWith('--'))) throw new Error(`Option ${flag} requires a value`);
    opts[field] = val.trim();
  }
  return opts;
}

function runVerifyMode(opts) {
  if (!opts.verifyPub) { process.stderr.write(`Error: --verify-envelope requires --verify-pub <pem>\n${USAGE}`); return 2; }
  const envRead = readRegularFileNoFollow(opts.verifyEnvelope); if (!envRead.ok) { process.stderr.write(`NOT CHECKED: ${envRead.reason}\n`); return 2; }
  const keyRead = readRegularFileNoFollow(opts.verifyPub, 256 * 1024); if (!keyRead.ok) { process.stderr.write(`NOT CHECKED: ${keyRead.reason}\n`); return 2; }
  let envObj; try { envObj = JSON.parse(envRead.buf.toString('utf8')); } catch (err) { process.stderr.write(`NOT CHECKED: invalid envelope JSON (${err.message})\n`); return 2; }
  const res = verifyDriftEnvelope(envObj, keyRead.buf.toString('utf8'));
  process.stdout.write(`${canonicalJson({ ok: res.ok, verified: res.verified, status: res.status, keyId: res.keyId || null, verdict: res.verdict || null, evidenceDigestSha256: res.evidenceDigestSha256 || null, reason: res.reason })}\n`);
  return res.ok ? 0 : (res.configError ? 2 : 1);
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.verifyEnvelope) return runVerifyMode(opts);
  if (!opts.historyDir && (!opts.baseline || !opts.current)) { process.stderr.write(`Error: provide --baseline + --current or --history-dir\n${USAGE}`); return 2; }
  let privateKeyPem = null;
  if (opts.signKey) {
    const kr = readRegularFileNoFollow(opts.signKey, 256 * 1024);
    if (!kr.ok) { process.stderr.write(`NOT CHECKED: ${kr.reason}\n`); return 2; }
    privateKeyPem = kr.buf.toString('utf8');
  }
  const report = trackPostureDrift({ baseline: opts.baseline, current: opts.current, historyDir: opts.historyDir, publicKeyPath: opts.verifyPub, maxBlockerAgeDays: opts.maxBlockerAgeDays, maxAdvisoryAgeDays: opts.maxAdvisoryAgeDays, now: opts.now });
  let envelope = null; let outputObj = report;
  if (privateKeyPem) {
    try { envelope = signDriftReport(report, privateKeyPem); outputObj = { ...report, dsse: envelope }; }
    catch (err) { process.stderr.write(`Error signing drift attestation: ${err.message}\n`); return 2; }
  }
  const canonicalOut = `${canonicalJson(outputObj)}\n`;
  const mdOut = renderDriftMarkdown(report);
  try {
    if (opts.envelopeOut && envelope) writeFileAtomicNoFollow(opts.envelopeOut, `${canonicalJson(envelope)}\n`);
    if (opts.out) writeFileAtomicNoFollow(opts.out, opts.out.endsWith('.dsse.json') && envelope ? `${canonicalJson(envelope)}\n` : (opts.md ? mdOut : canonicalOut));
  } catch (err) { process.stderr.write(`Error writing output: ${err.message}\n`); return 2; }
  process.stdout.write(opts.md && !opts.json ? mdOut : canonicalOut);
  return report.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
