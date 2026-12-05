#!/usr/bin/env node
'use strict';

/** GateTest Offline 10-Framework Regulatory Compliance Crosswalk CLI (zero-egress, Ed25519 DSSE v1). */
const { readRegularFileNoFollow, writeFileAtomic, aggregateCrosswalk, renderCsv, renderMarkdown, signCrosswalkAttestation, verifyCrosswalkAttestation } = require('../src/core/compliance-crosswalk');

const USAGE = 'GateTest Offline 10-Framework Compliance Crosswalk (zero-egress)\nUsage: gatetest-crosswalk --in-dir <dir> [--verify-pub <pub.pem>] [--out <json>] [--csv <csv>] [--md <md>] [--sign-key <priv.pem>] [--dsse <dsse.json>] [--json]\n       gatetest-crosswalk --verify-envelope <dsse.json> --verify-pub <pub.pem> [--json]\nExit codes: 0=PASSED/ADVISORY/verified/--help, 1=BLOCKED/invalid signature, 2=NOT CHECKED/usage/IO/symlink\n';
const VALUE_FLAGS = { '--in-dir': 'inDir', '--verify-pub': 'verifyPub', '--out': 'out', '--csv': 'csv', '--md': 'md', '--sign-key': 'signKey', '--dsse': 'dsse', '--verify-envelope': 'verifyEnvelope' };
const readUtf8 = (p, lbl) => { const r = readRegularFileNoFollow(p); return r.ok ? { ok: true, text: r.buffer.toString('utf8') } : { ok: false, error: `${lbl}: ${r.reason}` }; };

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const eq = arg.indexOf('='); const flag = eq === -1 ? arg : arg.slice(0, eq); const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown option: ${arg}`);
    const val = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
    if (typeof val !== 'string' || !val.trim() || (eq === -1 && val.startsWith('--'))) throw new Error(`Option ${flag} requires a value`);
    opts[key] = val.trim();
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  let opts; try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.verifyEnvelope && opts.inDir) { process.stderr.write(`Error: --verify-envelope and --in-dir cannot be combined\n${USAGE}`); return 2; }
  let publicKeyPem;
  if (opts.verifyPub) { const pub = readUtf8(opts.verifyPub, '--verify-pub'); if (!pub.ok) { process.stderr.write(`NOT CHECKED: ${pub.error}\n`); return 2; } publicKeyPem = pub.text; }
  if (opts.verifyEnvelope) {
    if (!publicKeyPem) { process.stderr.write('Error: --verify-pub <pub.pem> is required with --verify-envelope\n'); return 2; }
    const envRead = readUtf8(opts.verifyEnvelope, '--verify-envelope');
    if (!envRead.ok) { process.stderr.write(`NOT CHECKED: ${envRead.error}\n`); return 2; }
    let envObj; try { envObj = JSON.parse(envRead.text); } catch (err) { process.stderr.write(`NOT CHECKED: Invalid envelope JSON: ${err.message}\n`); return 2; }
    const v = verifyCrosswalkAttestation(envObj, publicKeyPem);
    const out = { ok: v.ok, verified: v.verified, status: v.status, reason: v.reason || null, keyId: v.keyId || null, verdict: v.verdict || null, crosswalkDigestSha256: v.crosswalkDigestSha256 || null };
    process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : `Crosswalk DSSE Verify: ${v.verified ? 'VERIFIED' : 'FAILED'} (${v.verdict || v.status})${v.reason ? ` — ${v.reason}` : ''}\n`);
    return v.verified ? 0 : (v.status === 'not-checked' ? 2 : 1);
  }
  if (!opts.inDir) { process.stderr.write(`Error: --in-dir <dir> or --verify-envelope <dsse.json> is required\n${USAGE}`); return 2; }
  if (opts.dsse && !opts.signKey) { process.stderr.write('Error: --sign-key <priv.pem> is required when using --dsse\n'); return 2; }
  let privateKeyPem;
  if (opts.signKey) { const priv = readUtf8(opts.signKey, '--sign-key'); if (!priv.ok) { process.stderr.write(`NOT CHECKED: ${priv.error}\n`); return 2; } privateKeyPem = priv.text; }
  const report = aggregateCrosswalk(opts.inDir, { publicKeyPem });
  let dsse = null;
  if (privateKeyPem) { try { dsse = signCrosswalkAttestation(report, privateKeyPem); } catch (err) { process.stderr.write(`Error signing crosswalk: ${err.message}\n`); return 2; } }
  const outputObj = dsse ? { ...report, dsse } : report;
  try {
    if (opts.out) writeFileAtomic(opts.out, `${JSON.stringify(opts.out.endsWith('.dsse.json') && dsse ? dsse : outputObj, null, 2)}\n`);
    if (opts.dsse && dsse) writeFileAtomic(opts.dsse, `${JSON.stringify(dsse, null, 2)}\n`);
    if (opts.csv) writeFileAtomic(opts.csv, renderCsv(report));
    if (opts.md) writeFileAtomic(opts.md, renderMarkdown(report));
  } catch (err) { process.stderr.write(`Error writing output: ${err.message}\n`); return 2; }
  process.stdout.write(opts.json ? `${JSON.stringify(outputObj, null, 2)}\n` : renderMarkdown(report));
  return report.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
