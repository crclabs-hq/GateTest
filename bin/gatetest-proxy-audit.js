#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { auditEdgeProxy, toSarif, renderMarkdown, signEdgeProxyReport, verifyEdgeProxyEnvelope, readFileNoFollow, writeFileAtomic } = require('../src/core/edge-proxy-posture');

const USAGE = [
  'Usage: gatetest-proxy-audit [--dir <path>] [--file <path>] [--sign-key <priv.pem>] [--out <out.json>] [--sarif <out.sarif>] [--verify <envelope.json> --pubkey <pub.pem>] [--json] [--help]',
  'Offline zero-egress Nginx, Caddy, and Apache reverse-proxy security posture auditor.',
].join('\n');
const SINGLE_FLAGS = { '--sign-key': 'signKey', '--out': 'out', '--sarif': 'sarif', '--verify': 'verify', '--pubkey': 'pubkey' };

function parseArgs(argv) {
  const opts = { dirs: [], files: [], signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const takeVal = () => {
      const val = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
      if (!val || (eq === -1 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      return val;
    };
    if (flag === '--dir') { opts.dirs.push(takeVal()); continue; }
    if (flag === '--file') { opts.files.push(takeVal()); continue; }
    const key = SINGLE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    opts[key] = takeVal();
  }
  return opts;
}

function readUtf8Strict(filePath, label) {
  const res = readFileNoFollow(path.resolve(filePath));
  if (!res.ok) throw new Error(`Failed to read ${label} (${filePath}): ${res.reason}`);
  return res.content;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`[gatetest-proxy-audit] ${err.message}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) {
    if (!opts.pubkey) { process.stderr.write('[gatetest-proxy-audit] --pubkey <pub.pem> is required with --verify\n'); return 2; }
    let parsed;
    let pubkeyPem;
    try {
      parsed = JSON.parse(readUtf8Strict(opts.verify, 'envelope'));
      pubkeyPem = readUtf8Strict(opts.pubkey, 'public key');
    } catch (err) { process.stderr.write(`[gatetest-proxy-audit] ${err.message}\n`); return 2; }
    const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
    const res = verifyEdgeProxyEnvelope(envelope, pubkeyPem);
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.reason}\n`);
    return res.verified ? 0 : 1;
  }
  const dirs = opts.dirs.length === 0 && opts.files.length === 0 ? ['.'] : opts.dirs;
  let report;
  let dsse = null;
  try {
    report = auditEdgeProxy({ dirs, files: opts.files });
    if (opts.signKey) dsse = signEdgeProxyReport(report, readUtf8Strict(opts.signKey, 'signing key'));
  } catch (err) { process.stderr.write(`[gatetest-proxy-audit] ${err.message}\n`); return 2; }
  const outputObj = dsse ? { ...report, dsse } : report;
  try {
    if (opts.out) writeFileAtomic(opts.out, `${JSON.stringify(outputObj, null, 2)}\n`);
    if (opts.sarif) writeFileAtomic(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
  } catch (err) { process.stderr.write(`[gatetest-proxy-audit] Failed writing output: ${err.message}\n`); return 2; }
  process.stdout.write(opts.json ? `${JSON.stringify(outputObj, null, 2)}\n` : `${renderMarkdown(report)}\n`);
  return report.exitCode;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
