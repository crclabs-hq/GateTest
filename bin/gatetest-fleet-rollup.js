#!/usr/bin/env node
'use strict';

/** GateTest Offline Multi-Repo Fleet Posture Rollup & Heat-Map CLI (zero-egress). */
const { readRegularFileAtomic, writeFileAtomic, rollupFleetPosture, renderFleetMarkdown, renderFleetHtmlHeatmap, signFleetRollup, verifyFleetRollupEnvelope } = require('../src/core/fleet-posture-rollup');

const USAGE = [
  'GateTest Offline Enterprise Fleet Posture Rollup (zero-egress)',
  'Usage: gatetest-fleet-rollup --fleet-dir <dir> [--verify-pub <pub.pem>] [--fleet-name <name>]',
  '       [--out <json>] [--md <md>] [--html <html>] [--sign-key <priv.pem>] [--envelope-out <dsse.json>] [--json]',
  '       gatetest-fleet-rollup --verify-envelope <dsse.json> --verify-pub <pub.pem> [--json]',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/invalid signature, 2=NOT CHECKED/usage/IO/symlink error', '',
].join('\n');

const VALUE_FLAGS = { '--fleet-dir': 'fleetDir', '--verify-pub': 'verifyPub', '--sign-key': 'signKey', '--verify-envelope': 'verifyEnvelope', '--out': 'out', '--md': 'md', '--html': 'html', '--envelope-out': 'envelopeOut', '--fleet-name': 'fleetName' };

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (VALUE_FLAGS[arg]) {
      const val = argv[++i];
      if (typeof val !== 'string' || !val.trim() || val.startsWith('--')) throw new Error(`Option ${arg} requires a value`);
      opts[VALUE_FLAGS[arg]] = val.trim();
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  let publicKeyPem;
  if (opts.verifyPub) {
    const res = readRegularFileAtomic(opts.verifyPub);
    if (!res.ok) { process.stderr.write(`NOT CHECKED: ${res.reason}\n`); return 2; }
    publicKeyPem = res.buffer.toString('utf8');
  }
  if (opts.verifyEnvelope) {
    if (!publicKeyPem) { process.stderr.write(`Error: --verify-pub <pem> is required with --verify-envelope\n${USAGE}`); return 2; }
    const envRes = readRegularFileAtomic(opts.verifyEnvelope);
    if (!envRes.ok) { process.stderr.write(`NOT CHECKED: ${envRes.reason}\n`); return 2; }
    let env;
    try { env = JSON.parse(envRes.buffer.toString('utf8')); } catch (err) { process.stderr.write(`NOT CHECKED: invalid envelope JSON (${err.message})\n`); return 2; }
    const v = verifyFleetRollupEnvelope(env, publicKeyPem);
    process.stdout.write(opts.json ? `${JSON.stringify(v, null, 2)}\n` : `${v.ok ? 'VERIFIED' : 'INVALID'}: ${v.ok ? `${v.status} (${v.keyId})` : v.reason}\n`);
    return v.ok ? 0 : (v.configError ? 2 : 1);
  }
  if (!opts.fleetDir) { process.stderr.write(`Error: --fleet-dir <dir> is required\n${USAGE}`); return 2; }
  let privateKeyPem;
  if (opts.signKey) {
    const res = readRegularFileAtomic(opts.signKey);
    if (!res.ok) { process.stderr.write(`NOT CHECKED: ${res.reason}\n`); return 2; }
    privateKeyPem = res.buffer.toString('utf8');
  }
  const rollup = rollupFleetPosture(opts.fleetDir, { publicKeyPem, fleetName: opts.fleetName });
  let outputObj = rollup; let dsse = null;
  if (privateKeyPem) {
    try { dsse = signFleetRollup(rollup, privateKeyPem); outputObj = { ...rollup, dsse }; }
    catch (err) { process.stderr.write(`Error signing rollup: ${err.message}\n`); return 2; }
  }
  try {
    if (opts.out) writeFileAtomic(opts.out, `${JSON.stringify(outputObj, null, 2)}\n`);
    if (opts.md) writeFileAtomic(opts.md, renderFleetMarkdown(rollup));
    if (opts.html) writeFileAtomic(opts.html, renderFleetHtmlHeatmap(rollup));
    if (opts.envelopeOut && dsse) writeFileAtomic(opts.envelopeOut, `${JSON.stringify(dsse, null, 2)}\n`);
  } catch (err) { process.stderr.write(`Error writing output: ${err.message}\n`); return 2; }
  process.stdout.write(opts.json ? `${JSON.stringify(outputObj, null, 2)}\n` : renderFleetMarkdown(rollup));
  return rollup.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
