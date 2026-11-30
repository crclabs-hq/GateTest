#!/usr/bin/env node
'use strict';

/** GateTest Offline Zero-Egress Executive Board Audit-Report Bundle CLI. */
const { readRegularFileAtomic, buildBoardReportBundle, writeBoardReportBundle, verifyBoardBundleEnvelope } = require('../src/core/sovereign-board-bundle');

const USAGE = [
  'GateTest Offline Zero-Egress Executive Board Audit-Report Bundle CLI',
  'Usage: gatetest-board-bundle --in-dir <dir> --out-dir <dir> [--org <name>] [--verify-pub <pem>] [--sign-key <pem>] [--json]',
  '       gatetest-board-bundle --verify-envelope <json> --verify-pub <pem> [--json]',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/invalid, 2=usage/IO/NOT CHECKED', '',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--in-dir': 'inDir', '--out-dir': 'outDir', '--org': 'org', '--verify-pub': 'verifyPub', '--sign-key': 'signKey', '--verify-envelope': 'verifyEnvelope' });

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const key = VALUE_FLAGS[arg];
    if (!key) throw new Error(`Unknown option: ${arg}`);
    const val = argv[++i];
    if (typeof val !== 'string' || !val.trim() || val.startsWith('--')) throw new Error(`Option ${arg} requires a value`);
    opts[key] = val.trim();
  }
  return opts;
}

function readTextOpt(filePath) {
  const r = readRegularFileAtomic(filePath);
  if (!r.ok) { process.stderr.write(`Error: ${r.reason}\n`); return null; }
  return r.buffer.toString('utf8');
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  const verifyPublicKeyPem = opts.verifyPub ? readTextOpt(opts.verifyPub) : undefined;
  if (opts.verifyPub && verifyPublicKeyPem === null) return 2;
  if (opts.verifyEnvelope) {
    if (!verifyPublicKeyPem) { process.stderr.write(`Error: --verify-pub <pem> is required\n${USAGE}`); return 2; }
    const envRaw = readTextOpt(opts.verifyEnvelope);
    if (envRaw === null) return 2;
    let envObj;
    try { envObj = JSON.parse(envRaw); } catch (err) { process.stderr.write(`Error: Invalid envelope JSON: ${err.message}\n`); return 2; }
    const vr = verifyBoardBundleEnvelope(envObj, verifyPublicKeyPem);
    process.stdout.write(opts.json ? `${JSON.stringify(vr, null, 2)}\n` : `Board Envelope: ${vr.ok ? `VERIFIED (${vr.verdict}, Grade ${vr.grade})` : `INVALID (${vr.reason})`}\n`);
    return vr.ok ? 0 : (vr.status === 'not-checked' ? 2 : 1);
  }
  if (!opts.inDir || !opts.outDir) { process.stderr.write(`Error: --in-dir and --out-dir are required\n${USAGE}`); return 2; }
  const signKeyPem = opts.signKey ? readTextOpt(opts.signKey) : undefined;
  if (opts.signKey && signKeyPem === null) return 2;
  let bundle; let written;
  try {
    bundle = buildBoardReportBundle(opts.inDir, { org: opts.org, verifyPublicKeyPem });
    written = writeBoardReportBundle(bundle, opts.outDir, { signKeyPem });
  } catch (err) { process.stderr.write(`Error: ${err.message}\n`); return 2; }
  const out = { ...bundle.summary, outDir: written.outDir, summaryPath: written.summaryPath, markdownPath: written.markdownPath, htmlPath: written.htmlPath, envelopePath: written.envelopePath };
  process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : `GateTest Board Bundle: ${out.verdict} | Grade ${out.grade} | Score ${out.postureScore === null ? 'N/A' : out.postureScore} -> ${written.outDir}\n`);
  return out.verdict === 'NOT CHECKED' ? 2 : (out.verdict === 'BLOCKED' ? 1 : 0);
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
