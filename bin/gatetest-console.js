#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { startSovereignConsole } = require('../src/core/sovereign-console');

function parseArgs(argv) {
  const opts = { dir: process.cwd(), port: 4173, pubkey: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--dir' && argv[i + 1]) { opts.dir = argv[++i]; continue; }
    if (arg === '--port' && argv[i + 1]) { opts.port = Number(argv[++i]); continue; }
    if (arg === '--pubkey' && argv[i + 1]) { opts.pubkey = argv[++i]; continue; }
    throw new Error(`Unknown or incomplete argument: ${arg}`);
  }
  return opts;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('Usage: gatetest-console --dir <evidence-dir> [--port <n>] [--pubkey <ed25519-pub.pem>]\n');
    return;
  }
  const publicKeyPem = args.pubkey ? fs.readFileSync(path.resolve(args.pubkey), 'utf8') : undefined;
  const instance = await startSovereignConsole({
    evidenceDir: path.resolve(args.dir),
    host: '127.0.0.1',
    port: args.port,
    publicKeyPem,
  });
  process.stdout.write(`GateTest Sovereign Audit Console listening at ${instance.url} (evidence: ${path.resolve(args.dir)})\n`);
  const shutdown = () => instance.close().then(() => process.exit(0));
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[gatetest-console] ${err.message || String(err)}\n`);
  process.exit(1);
});
