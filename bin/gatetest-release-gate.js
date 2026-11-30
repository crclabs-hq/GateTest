#!/usr/bin/env node
'use strict';

/**
 * GateTest Offline Sovereign Release-Readiness & Go/No-Go Approval Gate CLI.
 * Exit codes: 0 = PASSED/ADVISORY/verified, 1 = BLOCKED/tampered, 2 = NOT CHECKED/args/symlink refusal.
 */

const {
  evaluateReleaseReadiness, renderMarkdown, signReleaseCertificate,
  verifyReleaseCertificate, readFileNoFollow, writeFileAtomicNoFollow,
} = require('../src/core/release-readiness-gate');

function takeVal(argv, idx, flag) {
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
  const opts = { dir: null, release: null, policy: null, pubkeys: [], now: null, signKey: null, out: null, markdown: null, verify: null, json: false, help: false };
  const map = { '--dir': 'dir', '--release': 'release', '--policy': 'policy', '--now': 'now', '--sign-key': 'signKey', '--out': 'out', '--markdown': 'markdown', '--verify': 'verify' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--pubkey' || a.startsWith('--pubkey=')) { const r = takeVal(argv, i, '--pubkey'); opts.pubkeys.push(r.val); i = r.next; continue; }
    const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (Object.prototype.hasOwnProperty.call(map, flag)) { const r = takeVal(argv, i, flag); opts[map[flag]] = r.val; i = r.next; continue; }
    throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function readUtf8Safe(filePath, label) {
  const r = readFileNoFollow(filePath);
  if (!r.ok) throw new Error(`Unable to read ${label} "${filePath}": ${r.reason}`);
  return r.buf.toString('utf8');
}

function printUsage() {
  process.stdout.write(
    'Usage:\n'
    + '  gatetest-release-gate --dir <release-dir> [--release <ver>] [--policy <json>] [--pubkey <pem>]... [--now <iso8601>] [--sign-key <pem>] [--out <path>] [--markdown <path>] [--json]\n'
    + '  gatetest-release-gate --verify <cert.dsse.json> --pubkey <pem> [--json]\n',
  );
}

function run() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`[gatetest-release-gate] ${err.message}\n`);
    process.exit(2);
  }
  if (args.help) { printUsage(); process.exit(0); }
  try {
    if (args.verify) {
      if (args.dir || !args.pubkeys.length) {
        process.stderr.write('[gatetest-release-gate] --verify requires --pubkey <pem> and cannot be combined with --dir\n');
        process.exit(2);
      }
      const res = verifyReleaseCertificate(JSON.parse(readUtf8Safe(args.verify, 'certificate')), readUtf8Safe(args.pubkeys[0], 'public key'));
      process.stdout.write(args.json ? `${JSON.stringify(res, null, 2)}\n` : `[gatetest-release-gate] verify ok=${res.ok} status=${res.status} (${res.reason})\n`);
      process.exit(res.ok ? 0 : (res.status === 'not-checked' ? 2 : 1));
    }
    if (!args.dir) { process.stderr.write('[gatetest-release-gate] Missing required --dir <release-dir>\n'); printUsage(); process.exit(2); }
    const policy = args.policy ? JSON.parse(readUtf8Safe(args.policy, 'policy')) : undefined;
    const trustedPublicKeysPem = args.pubkeys.map((p) => readUtf8Safe(p, 'public key'));
    const report = evaluateReleaseReadiness(args.dir, { release: args.release, policy, trustedPublicKeysPem, nowIso: args.now });
    const certificate = args.signKey ? signReleaseCertificate(report, readUtf8Safe(args.signKey, 'signing key')) : null;
    if (args.out) writeFileAtomicNoFollow(args.out, `${JSON.stringify(certificate || report, null, 2)}\n`);
    if (args.markdown) writeFileAtomicNoFollow(args.markdown, renderMarkdown(report));
    process.stdout.write(args.json ? `${JSON.stringify(certificate ? { report, certificate } : report, null, 2)}\n` : `[gatetest-release-gate] release=${report.release} decision=${report.decision} verdict=${report.verdict} (${report.reason})\n`);
    process.exit(report.exitCode);
  } catch (err) {
    process.stderr.write(`[gatetest-release-gate] ${err.message}\n`);
    process.exit(2);
  }
}

run();
