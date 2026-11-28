#!/usr/bin/env node
'use strict';

/**
 * GateTest Sovereign Executive CISO & Board Security & Compliance Brief CLI.
 * Generates print-ready zero-JS HTML, 1-page Markdown, JSON, and optional
 * Ed25519 DSSE v1 attested board briefings from per-repository evidence.
 */

const path = require('node:path');
const { buildBoardAuditBrief, writeBoardAuditBrief } = require('../src/core/board-audit-brief');

const USAGE = [
  'Usage: gatetest-board-brief --repos-dir <dir> --out <out-dir> [options]',
  'Options:',
  '  --repos-dir <dir>     Per-repository evidence root directory (required)',
  '  --out <out-dir>       Output directory for brief HTML/MD/JSON/DSSE (required)',
  '  --pubkey <pub.pem>    Shared Ed25519 public key PEM for offline verification',
  '  --sign-key <priv.pem> Ed25519 private key PEM to sign board-brief.dsse.json',
  '  --title <str>         Executive brief title',
  '  --org <str>           Organization name for the brief header',
  '  --fail-on-blocked     Exit 1 if portfolio verdict is BLOCKED (default: 0)',
  '  --json                Emit machine-readable JSON summary to stdout',
  '  -h, --help            Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({
  '--repos-dir': 'reposDir',
  '--out': 'outDir',
  '--pubkey': 'pubkey',
  '--sign-key': 'signKey',
  '--title': 'title',
  '--org': 'org',
});

function parseArgs(argv) {
  const opts = {
    reposDir: null, outDir: null, pubkey: null, signKey: null,
    title: null, org: null, failOnBlocked: false, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--fail-on-blocked') { opts.failOnBlocked = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    if (eq !== -1) opts[key] = arg.slice(eq + 1);
    else if (i + 1 < argv.length) opts[key] = argv[++i];
    else throw new Error(`Missing value for ${flag}`);
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`[gatetest-board-brief] ${err.message}\n${USAGE}\n`);
    process.exit(2);
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (!opts.reposDir || !opts.outDir) {
    process.stderr.write(`[gatetest-board-brief] Both --repos-dir and --out are required\n${USAGE}\n`);
    process.exit(2);
  }

  let brief;
  let written;
  try {
    brief = buildBoardAuditBrief(path.resolve(opts.reposDir), {
      publicKeyPath: opts.pubkey ? path.resolve(opts.pubkey) : null,
      privateKeyPath: opts.signKey ? path.resolve(opts.signKey) : null,
      title: opts.title || undefined,
      org: opts.org || undefined,
    });
    written = writeBoardAuditBrief(brief, path.resolve(opts.outDir));
  } catch (err) {
    const payload = { ok: false, verdict: 'NOT CHECKED', grade: 'NOT CHECKED', error: err.message || String(err), code: err.code || 'ERR_BOARD_BRIEF' };
    if (opts.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`[gatetest-board-brief] ${payload.error}\n`);
    process.exit(2);
  }

  const output = {
    schemaVersion: brief.schemaVersion, ok: brief.ok, reason: brief.reason,
    title: brief.title, org: brief.org, generatedAt: brief.generatedAt,
    verdict: brief.verdict, grade: brief.grade, briefDigestSha256: brief.briefDigestSha256,
    signed: brief.signed, signingKeyId: brief.signingKeyId, summary: brief.summary,
    outDir: written.outDir, htmlPath: written.htmlPath, markdownPath: written.markdownPath,
    jsonPath: written.jsonPath, dssePath: written.dssePath,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
  else {
    process.stdout.write(
      `GateTest Executive Board Brief: Grade ${brief.grade} (${brief.verdict}, ${brief.summary.totalRepos} repos, `
      + `${brief.summary.signatureCoveragePct}% Ed25519, digest ${brief.briefDigestSha256.slice(0, 12)}) -> ${written.outDir}\n`,
    );
  }

  if (!brief.ok || brief.verdict === 'NOT CHECKED') process.exit(2);
  if (opts.failOnBlocked && brief.verdict === 'BLOCKED') process.exit(1);
  process.exit(0);
}

main();
