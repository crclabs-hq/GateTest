#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { auditAgentPolicyDir, verifyAgentPolicyAttestation } = require('../src/core/agent-policy-verifier');

const USAGE = [
  'Usage: gatetest-agent-policy [--dir <dir>] [--sign-key <priv.pem>] [--out <out.json>] [--verify <dsse.json> --pubkey <pub.pem>] [--json] [--help]',
  'Offline zero-egress AI agent & MCP configuration policy verifier.',
].join('\n');
const FLAG_MAP = { '--dir': 'dir', '--sign-key': 'signKey', '--out': 'out', '--verify': 'verify', '--pubkey': 'pubkey' };

function parseArgs(argv) {
  const opts = { dir: '.', signKey: null, out: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = FLAG_MAP[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    const val = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
    if (!val || (eq === -1 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    opts[key] = val;
  }
  return opts;
}

function readUtf8(filePath, label) {
  try { return fs.readFileSync(path.resolve(filePath), 'utf8'); } catch (err) {
    throw new Error(`Failed to read ${label} (${filePath}): ${err.message}`);
  }
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`[gatetest-agent-policy] ${err.message}\n`);
    return 2;
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) {
    if (!opts.pubkey) { process.stderr.write('[gatetest-agent-policy] --pubkey <pub.pem> is required with --verify\n'); return 2; }
    let parsed;
    let pubkeyPem;
    try {
      parsed = JSON.parse(readUtf8(opts.verify, 'attestation'));
      pubkeyPem = readUtf8(opts.pubkey, 'public key');
    } catch (err) {
      process.stderr.write(`[gatetest-agent-policy] ${err.message}\n`);
      return 2;
    }
    const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
    const res = verifyAgentPolicyAttestation(envelope, pubkeyPem);
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.reason}\n`);
    return res.verified ? 0 : 1;
  }
  let result;
  try {
    const privateKeyPem = opts.signKey ? readUtf8(opts.signKey, 'signing key') : undefined;
    result = auditAgentPolicyDir(opts.dir, { privateKeyPem });
  } catch (err) {
    process.stderr.write(`[gatetest-agent-policy] ${err.message}\n`);
    return 2;
  }
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
  process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.markdownSummary}\n`);
  return result.exitCode;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
