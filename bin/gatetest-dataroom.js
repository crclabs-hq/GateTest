#!/usr/bin/env node
'use strict';

/**
 * GateTest Sovereign Data-Room Packager & Offline Verifier CLI.
 * Exit codes: 0 = PASSED/ADVISORY, 1 = BLOCKED/tamper/bad signature, 2 = NOT CHECKED/args/symlink refusal.
 */

const { packageDataRoom, verifyDataRoom } = require('../src/core/dataroom-packager');

function takeValue(argv, idx, flag) {
  const eq = argv[idx].indexOf('=');
  if (eq !== -1) {
    const v = argv[idx].slice(eq + 1);
    if (!v) throw new Error(`Missing value for ${flag}`);
    return { val: v, next: idx };
  }
  if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
  return { val: argv[idx + 1], next: idx + 1 };
}

function parseArgs(argv) {
  const opts = {
    evidenceDir: null, out: null, verify: null, key: null, pubkey: null,
    title: null, client: null, requireSignature: false, json: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--require-signature') { opts.requireSignature = true; continue; }
    if (a === '--evidence-dir' || a.startsWith('--evidence-dir=')) {
      const r = takeValue(argv, i, '--evidence-dir'); opts.evidenceDir = r.val; i = r.next; continue;
    }
    if (a === '--out' || a.startsWith('--out=')) {
      const r = takeValue(argv, i, '--out'); opts.out = r.val; i = r.next; continue;
    }
    if (a === '--verify' || a.startsWith('--verify=')) {
      const r = takeValue(argv, i, '--verify'); opts.verify = r.val; i = r.next; continue;
    }
    if (a === '--key' || a.startsWith('--key=')) {
      const r = takeValue(argv, i, '--key'); opts.key = r.val; i = r.next; continue;
    }
    if (a === '--pubkey' || a.startsWith('--pubkey=')) {
      const r = takeValue(argv, i, '--pubkey'); opts.pubkey = r.val; i = r.next; continue;
    }
    if (a === '--title' || a.startsWith('--title=')) {
      const r = takeValue(argv, i, '--title'); opts.title = r.val; i = r.next; continue;
    }
    if (a === '--client' || a.startsWith('--client=')) {
      const r = takeValue(argv, i, '--client'); opts.client = r.val; i = r.next; continue;
    }
    throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function printUsage() {
  process.stdout.write(
    'Usage:\n'
    + '  gatetest-dataroom --evidence-dir <dir> --out <out-dir> [--key <priv.pem>] [--pubkey <pub.pem>] [--title <str>] [--client <str>] [--json]\n'
    + '  gatetest-dataroom --verify <bundle-dir> [--pubkey <pub.pem>] [--require-signature] [--json]\n',
  );
}

function run() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`[gatetest-dataroom] ${err.message}\n`);
    process.exit(2);
  }
  if (args.help) { printUsage(); process.exit(0); }

  if (args.verify) {
    if (args.evidenceDir || args.out) {
      process.stderr.write('[gatetest-dataroom] Cannot combine --verify with --evidence-dir/--out\n');
      process.exit(2);
    }
    const res = verifyDataRoom(args.verify, { publicKeyPath: args.pubkey, requireSignature: args.requireSignature });
    if (args.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else process.stdout.write(`[gatetest-dataroom] verify verdict=${res.verdict} files=${res.verifiedFiles.length}/${res.fileCount} signature=${res.signature.status} (${res.reason})\n`);
    process.exit(res.exitCode);
  }

  if (!args.evidenceDir || !args.out) {
    process.stderr.write('[gatetest-dataroom] Package mode requires --evidence-dir <dir> and --out <out-dir>\n');
    printUsage();
    process.exit(2);
  }

  const res = packageDataRoom(args.evidenceDir, args.out, {
    privateKeyPath: args.key,
    publicKeyPath: args.pubkey,
    title: args.title,
    client: args.client,
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.outDir) {
    process.stdout.write(`[gatetest-dataroom] packaged ${res.fileCount} file(s) -> ${res.outDir} (verdict=${res.verdict}, signed=${res.signed}, sha256sums=${res.sha256sumsDigest})\n`);
  } else {
    process.stderr.write(`[gatetest-dataroom] ${res.verdict}: ${res.reason}\n`);
  }
  process.exit(res.exitCode);
}

run();
