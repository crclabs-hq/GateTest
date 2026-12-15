'use strict';

/**
 * CLI handler for `gatetest verify-report <report.json> [--public-key <pub.pem> | --key <key>]`.
 * Supports offline Ed25519 public-key verification (GT-4.5) and legacy HMAC-SHA256 shared-secret verification.
 */

const fs = require('fs');
const { verifyReport, signingKeyProblem } = require('./report-provenance');

const MAX_PUBKEY_BYTES = 64 * 1024;

function parseArgs(argv) {
  let file = null;
  let keyArg = null;
  let pubKeyPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--key') keyArg = argv[++i] || '';
    else if (a.startsWith('--key=')) keyArg = a.slice(6);
    else if (a === '--public-key' || a === '--pubkey') pubKeyPath = argv[++i] || '';
    else if (a.startsWith('--public-key=')) pubKeyPath = a.slice(13);
    else if (a.startsWith('--pubkey=')) pubKeyPath = a.slice(9);
    else if (!a.startsWith('--') && !file) file = a;
  }
  return { file, keyArg, pubKeyPath };
}

function readPublicKeyPem(pubKeyPath) {
  const st = fs.lstatSync(pubKeyPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PUBKEY_BYTES) {
    throw new Error('public key must be a regular file <= 64 KiB');
  }
  return fs.readFileSync(pubKeyPath, 'utf8');
}

function main(argv = [], env = process.env) {
  const { file, keyArg, pubKeyPath } = parseArgs(argv);
  if (!file) {
    console.error('usage: gatetest verify-report <report.json> [--public-key <pub.pem> | --key <key>]  (or GATETEST_REPORT_PUBLIC_KEY / GATETEST_REPORT_SIGNING_KEY)');
    return 2;
  }
  if (pubKeyPath !== null && keyArg !== null) {
    console.error('verify-report: pass either --public-key or --key, not both');
    return 2;
  }
  // Check the report file first: "file not found" is the real problem when both are wrong.
  let report;
  try {
    report = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`verify-report: cannot read ${file}: ${err.code === 'ENOENT' ? 'file not found' : err.message}`);
    return 2;
  }

  let v;
  const envPubPem = env.GATETEST_REPORT_PUBLIC_KEY;
  if (pubKeyPath !== null) {
    if (!pubKeyPath) {
      console.error('verify-report: --public-key requires a PEM file path');
      return 2;
    }
    let pubPem;
    try {
      pubPem = readPublicKeyPem(pubKeyPath);
    } catch (err) {
      console.error(`verify-report: cannot read public key ${pubKeyPath}: ${err.code === 'ENOENT' ? 'file not found' : err.message}`);
      return 2;
    }
    v = verifyReport(report, pubPem, { publicKeyOnly: true });
  } else if (keyArg === null && envPubPem && (!env.GATETEST_REPORT_SIGNING_KEY || (report && report.signature && report.signature.algorithm === 'Ed25519'))) {
    v = verifyReport(report, envPubPem, { publicKeyOnly: true });
  } else {
    const key = keyArg !== null ? keyArg : env.GATETEST_REPORT_SIGNING_KEY;
    if (!key) {
      console.error('verify-report: no key — pass --public-key <pub.pem> or --key <key> (or set GATETEST_REPORT_PUBLIC_KEY / GATETEST_REPORT_SIGNING_KEY)');
      return 2;
    }
    const keyProblem = signingKeyProblem(key);
    if (keyProblem) {
      console.error(`verify-report: ${keyProblem}`);
      return 2;
    }
    v = verifyReport(report, key, { hmacOnly: true });
  }

  const p = (report && typeof report === 'object' && !Array.isArray(report) && report.provenance && typeof report.provenance === 'object') ? report.provenance : {};
  process.stdout.write(`${v.ok ? 'VERIFIED' : 'NOT VERIFIED'}: ${v.reason}\n`);
  if (p.engine && typeof p.engine === 'object') {
    const count = p.findings && p.findings.count !== undefined ? p.findings.count : '?';
    const digest = p.findings && typeof p.findings.sha256 === 'string' ? p.findings.sha256.slice(0, 12) : '?';
    process.stdout.write(`  engine ${p.engine.name} v${p.engine.version}${p.engine.commit ? ` @ ${p.engine.commit}` : ''} · gate ${p.gateStatus} · ${count} findings · digest ${digest}…\n`);
  }
  if (p.policy && typeof p.policy === 'object') {
    const d = (f) => (!f || typeof f !== 'object' || !f.present ? 'absent' : typeof f.sha256 === 'string' ? `${f.sha256.slice(0, 12)}…` : 'unreadable');
    process.stdout.write(`  policy .gatetest.json ${d(p.policy.configFile)} · .gatetestignore ${d(p.policy.ignoreFile)}\n`);
  }
  return v.ok ? 0 : 1;
}

module.exports = { main, parseArgs };
