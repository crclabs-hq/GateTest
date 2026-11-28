#!/usr/bin/env node
'use strict';

/**
 * GateTest Offline Ed25519 Security Baseline & Downward-Only Ratchet CLI.
 * Exit codes: 0 = PASSED/ADVISORY/init ok, 1 = BLOCKED, 2 = NOT CHECKED/args/symlink refusal.
 */

const { createSignedBaseline, signBaselineSnapshot, evaluateRatchet, renderMarkdown, writeBaselineFileNoFollow, readKeyPemInput } = require('../src/core/security-baseline-ratchet');

const VALUE_FLAGS = new Map([['--sarif', 'sarif'], ['--out', 'out'], ['--baseline', 'baseline'], ['--sign-key', 'signKey'], ['--pubkey', 'pubkey'], ['--tighten-out', 'tightenOut'], ['--now', 'now']]);
const BOOL_FLAGS = new Map([['--help', 'help'], ['-h', 'help'], ['--json', 'json'], ['--markdown', 'markdown'], ['--require-signature', 'requireSignature'], ['--fail-stale', 'failStale'], ['--warn-unratcheted', 'warnUnratcheted']]);

function parseArgs(argv) {
  const opts = { cmd: null, sarif: null, out: null, baseline: null, signKey: null, pubkey: null, tightenOut: null, now: null, requireSignature: false, failStale: false, warnUnratcheted: false, markdown: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (BOOL_FLAGS.has(a)) { opts[BOOL_FLAGS.get(a)] = true; continue; }
    if (!a.startsWith('-') && !opts.cmd) { opts.cmd = a; continue; }
    const eq = a.indexOf('=');
    const flag = eq === -1 ? a : a.slice(0, eq);
    const field = VALUE_FLAGS.get(flag);
    if (!field) throw new Error(`Unknown argument: ${a}`);
    const val = eq === -1 ? argv[++i] : a.slice(eq + 1);
    if (!val) throw new Error(`Missing value for ${flag}`);
    opts[field] = val;
  }
  return opts;
}

const printUsage = () => process.stdout.write(
  'Usage:\n'
  + '  gatetest-ratchet init --sarif <path> --out <baseline.json> [--sign-key <pem>] [--now <iso>] [--json]\n'
  + '  gatetest-ratchet check --baseline <path> --sarif <path> [--pubkey <pem>] [--require-signature] [--tighten-out <path> [--sign-key <pem>]] [--warn-unratcheted] [--fail-stale] [--markdown] [--json]\n',
);

const emit = (opts, payload, summaryLine) => process.stdout.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : (opts.markdown ? renderMarkdown(payload) : `${summaryLine}\n`));

function runInit(opts) {
  if (!opts.sarif || !opts.out) { process.stderr.write('[gatetest-ratchet] init requires --sarif <path> and --out <baseline.json>\n'); process.exit(2); }
  const created = createSignedBaseline(opts.sarif, { privateKeyPath: opts.signKey, now: opts.now });
  if (!created.ok) { emit(opts, created, `[gatetest-ratchet] init ${created.verdict}: ${created.reason}`); process.exit(created.exitCode); }
  try {
    const written = writeBaselineFileNoFollow(opts.out, created.artifact);
    const out = { ok: true, verdict: 'PASSED', signed: created.signed, keyId: created.keyId, entryCount: created.baseline.entryCount, outPath: written.path, sha256: written.sha256 };
    emit(opts, out, `[gatetest-ratchet] initialized baseline (${out.entryCount} finding(s), signed=${out.signed}) -> ${out.outPath}`);
    process.exit(0);
  } catch (err) { process.stderr.write(`[gatetest-ratchet] write failed: ${err.message}\n`); process.exit(2); }
}

function runCheck(opts) {
  if (!opts.baseline || !opts.sarif) { process.stderr.write('[gatetest-ratchet] check requires --baseline <path> and --sarif <path>\n'); process.exit(2); }
  const res = evaluateRatchet({ baselineInput: opts.baseline, currentSarifInput: opts.sarif, publicKeyPath: opts.pubkey, requireSignature: opts.requireSignature, failOnStaleBaseline: opts.failStale, warnOnUnratchetedDebt: opts.warnUnratcheted, now: opts.now });
  let tightenedPath = null;
  if (opts.tightenOut && res.ratchetTightened && res.nextBaseline) {
    if (res.signature.signed && !opts.signKey) { process.stderr.write('[gatetest-ratchet] Refusing unsigned tightened baseline for a signed baseline; pass --sign-key <pem>\n'); process.exit(2); }
    try {
      let artifact = res.nextBaseline;
      if (opts.signKey) {
        const keyRes = readKeyPemInput(null, opts.signKey, 'signing key');
        if (!keyRes.ok) throw new Error(keyRes.reason);
        artifact = signBaselineSnapshot(res.nextBaseline, keyRes.pem).envelope;
      }
      tightenedPath = writeBaselineFileNoFollow(opts.tightenOut, artifact).path;
    } catch (err) { process.stderr.write(`[gatetest-ratchet] tighten write failed: ${err.message}\n`); process.exit(2); }
  }
  emit(opts, tightenedPath ? { ...res, tightenedPath } : res, `[gatetest-ratchet] verdict=${res.verdict} reason=${res.reason} new=${res.newFindings.length} resolved=${res.resolvedFindings.length} remaining=${res.remainingFindings.length}${tightenedPath ? ` tightened=${tightenedPath}` : ''}`);
  process.exit(res.exitCode);
}

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-ratchet] ${err.message}\n`); process.exit(2); }
if (args.help || !args.cmd) { printUsage(); process.exit(args.help ? 0 : 2); }
if (args.cmd === 'init') runInit(args);
else if (args.cmd === 'check') runCheck(args);
else { process.stderr.write(`[gatetest-ratchet] Unknown subcommand: ${args.cmd}\n`); process.exit(2); }
