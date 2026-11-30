#!/usr/bin/env node
'use strict';

/**
 * GateTest Sovereign Multi-Repo Static Compliance Portal CLI.
 * Generates a zero-JS, zero-egress static HTTPS compliance portal from
 * per-repository evidence directories.
 */

const path = require('node:path');
const { writeCompliancePortal } = require('../src/core/sovereign-portal');

const USAGE = [
  'Usage: gatetest-portal --repos-dir <dir> --out <out-dir> [options]',
  'Options:',
  '  --repos-dir <dir>   Per-repository evidence root directory (required)',
  '  --out <out-dir>     Output directory for static portal HTML/manifest (required)',
  '  --pubkey <key.pem>  Shared Ed25519 public key PEM for offline verification',
  '  --title <title>     Portal display title',
  '  --fail-on-blocked   Exit 1 if any repository verdict is BLOCKED (default: 0)',
  '  --json              Emit machine-readable JSON summary to stdout',
  '  -h, --help          Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({
  '--repos-dir': 'reposDir',
  '--out': 'outDir',
  '--pubkey': 'pubkey',
  '--title': 'title',
});

function parseArgs(argv) {
  const opts = { reposDir: null, outDir: null, pubkey: null, title: null, failOnBlocked: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--fail-on-blocked') { opts.failOnBlocked = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    if (eq !== -1) {
      opts[key] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length) {
      opts[key] = argv[++i];
    } else {
      throw new Error(`Missing value for ${flag}`);
    }
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`[gatetest-portal] ${err.message}\n${USAGE}\n`);
    process.exit(2);
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (!opts.reposDir || !opts.outDir) {
    process.stderr.write(`[gatetest-portal] Both --repos-dir and --out are required\n${USAGE}\n`);
    process.exit(2);
  }

  let result;
  try {
    result = writeCompliancePortal(path.resolve(opts.reposDir), path.resolve(opts.outDir), {
      publicKeyPath: opts.pubkey ? path.resolve(opts.pubkey) : null,
      title: opts.title || undefined,
    });
  } catch (err) {
    const payload = { ok: false, verdict: 'NOT CHECKED', error: err.message || String(err), code: err.code || 'ERR_PORTAL' };
    if (opts.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`[gatetest-portal] ${payload.error}\n`);
    process.exit(2);
  }

  const output = {
    schemaVersion: result.schemaVersion, ok: result.ok, reason: result.reason, verdict: result.verdict,
    generatedAt: result.generatedAt, title: result.title, portalDigestSha256: result.portalDigestSha256,
    outDir: result.outDir, indexPath: result.indexPath, manifestPath: result.manifestPath,
    summary: result.summary, notChecked: result.notChecked,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  else {
    process.stdout.write(
      `GateTest Sovereign Compliance Portal: ${result.verdict} (${result.summary.totalRepos} repos, `
      + `${result.summary.verifiedSignatures} verified signatures, digest ${result.portalDigestSha256.slice(0, 12)}) -> ${result.outDir}\n`,
    );
  }

  if (!result.ok || result.summary.totalRepos === 0) process.exit(2);
  if (opts.failOnBlocked && result.verdict === 'BLOCKED') process.exit(1);
  process.exit(0);
}

main();
