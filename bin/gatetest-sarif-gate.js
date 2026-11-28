#!/usr/bin/env node
'use strict';

const { readFileAtomicNoFollow, writeFileAtomicNoFollow, evaluateSarifFiles, verifySarifGateDsse } = require('../src/core/sarif-policy-gate');

const USAGE = [
  'Usage: gatetest-sarif-gate [--sarif a.sarif,b.sarif] [file.sarif ...] [--waivers f.json] [--waiver-pubkey pub.pem]',
  '       [--sign-key priv.pem] [--out out.json] [--verify dsse.json --pubkey pub.pem] [--fail-on error] [--max-warnings n] [--now iso] [--json] [--help]',
].join('\n') + '\n';

function parseArgs(argv) {
  const opts = { sarif: [], waivers: null, waiverPubkey: null, signKey: null, out: null, verify: null, pubkey: null, failOn: null, maxWarnings: null, nowIso: null, json: false, help: false };
  const val = (i, f) => { if (i + 1 >= argv.length || !argv[i + 1]) throw new Error(`Missing value for ${f}`); return argv[i + 1]; };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--sarif') opts.sarif.push(...val(i++, a).split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--waivers') opts.waivers = val(i++, a);
    else if (a === '--waiver-pubkey') opts.waiverPubkey = val(i++, a);
    else if (a === '--sign-key') opts.signKey = val(i++, a);
    else if (a === '--out') opts.out = val(i++, a);
    else if (a === '--verify') opts.verify = val(i++, a);
    else if (a === '--pubkey') opts.pubkey = val(i++, a);
    else if (a === '--fail-on') opts.failOn = val(i++, a).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--now') opts.nowIso = val(i++, a);
    else if (a === '--max-warnings') { const n = Number(val(i++, a)); if (!Number.isInteger(n) || n < 0) throw new Error('--max-warnings must be a non-negative integer'); opts.maxWarnings = n; }
    else if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
    else opts.sarif.push(a);
  }
  return opts;
}

function readRequiredPem(filePath, label) {
  const res = readFileAtomicNoFollow(filePath);
  if (!res.ok) { const err = new Error(`${label}: ${res.reason}`); err.exitCode = 2; throw err; }
  return res.content;
}

function runVerify(args) {
  if (!args.pubkey) { process.stderr.write('[gatetest-sarif-gate] --verify requires --pubkey <pub.pem>\n'); return 2; }
  const envRead = readFileAtomicNoFollow(args.verify);
  if (!envRead.ok) { process.stderr.write(`[gatetest-sarif-gate] ${envRead.reason}\n`); return 2; }
  const pubPem = readRequiredPem(args.pubkey, '--pubkey');
  let parsed;
  try { parsed = JSON.parse(envRead.content); } catch (err) { process.stderr.write(`[gatetest-sarif-gate] Invalid JSON in ${args.verify}: ${err.message}\n`); return 2; }
  const ver = verifySarifGateDsse(parsed && typeof parsed === 'object' && !parsed.payloadType && parsed.dsse ? parsed.dsse : parsed, pubPem);
  process.stdout.write(args.json ? `${JSON.stringify(ver, null, 2)}\n` : `SARIF Gate Attestation: ${ver.status}${ver.ok ? ` (verdict=${ver.verdict}, keyId=${ver.keyId})` : ` — ${ver.reason}`}\n`);
  return ver.ok ? 0 : (ver.status === 'NOT CHECKED' ? 2 : 1);
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-sarif-gate] ${err.message}\n${USAGE}`); process.exit(2); }
  if (args.help) { process.stdout.write(USAGE); process.exit(0); }
  if (args.verify) process.exit(runVerify(args));
  if (!args.sarif.length) { process.stderr.write('[gatetest-sarif-gate] NOT CHECKED: no SARIF files provided\n'); process.exit(2); }
  const waiverPublicKeyPem = args.waiverPubkey ? readRequiredPem(args.waiverPubkey, '--waiver-pubkey') : undefined;
  const privateKeyPem = args.signKey ? readRequiredPem(args.signKey, '--sign-key') : undefined;
  const result = evaluateSarifFiles(args.sarif, {
    waiversPath: args.waivers || undefined, waiverPublicKeyPem, privateKeyPem,
    failOnLevels: args.failOn || undefined, maxWarnings: args.maxWarnings, nowIso: args.nowIso || undefined,
  });
  if (args.out) writeFileAtomicNoFollow(args.out, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(args.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.markdownReport}\n`);
  process.exit(result.exitCode);
}

try { main(); } catch (err) {
  process.stderr.write(`[gatetest-sarif-gate] ${err && err.message ? err.message : String(err)}\n`);
  process.exit(err && (err.exitCode === 2 || err.code === 'SYMLINK_REFUSED' || err.code === 'NOT_REGULAR_FILE' || err.code === 'INVALID_PATH') ? 2 : 1);
}
