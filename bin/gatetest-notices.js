#!/usr/bin/env node
'use strict';

/** Offline THIRD-PARTY-NOTICES & Attribution Bundle CLI (`gatetest-notices`). */

const { generateNoticesFromSbomFile, writeThirdPartyNotices, verifyThirdPartyNoticesDsse, readRegularFileNoFollow } = require('../src/core/license-notice-generator');

const USAGE = 'Usage: gatetest-notices [--sbom <sbom.cdx.json>] [--out <dir>] [--product <name>] [--fail-on-copyleft] [--sign-key <priv.pem>] [--verify <dsse.json> --pubkey <pub.pem>] [--json] [--help]';
const VALUE_FLAGS = new Map([['--sbom', 'sbom'], ['--out', 'out'], ['--product', 'product'], ['--sign-key', 'signKey'], ['--verify', 'verify'], ['--pubkey', 'pubkey']]);

function parseArgs(argv) {
  const opts = { failOnCopyleft: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--fail-on-copyleft') opts.failOnCopyleft = true;
    else if (arg === '--json') opts.json = true;
    else if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) return { error: `Missing value for ${arg}` };
      opts[VALUE_FLAGS.get(arg)] = next; i += 1;
    } else return { error: `Unknown argument: ${arg}` };
  }
  return opts;
}

const emit = (asJson, payload, text, isErr = false) => {
  if (asJson) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else (isErr ? process.stderr : process.stdout).write(`${text}\n`);
};

function runVerify(opts) {
  if (!opts.pubkey) { emit(opts.json, { verified: false, status: 'not-checked', reason: '--pubkey is required with --verify' }, '[gatetest-notices] ERROR: --pubkey is required with --verify', true); return 2; }
  const dsseFile = readRegularFileNoFollow(opts.verify);
  if (!dsseFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: dsseFile.reason }, `[gatetest-notices] NOT CHECKED: ${dsseFile.reason}`, true); return 2; }
  const pubFile = readRegularFileNoFollow(opts.pubkey, 64 * 1024);
  if (!pubFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: pubFile.reason }, `[gatetest-notices] NOT CHECKED: ${pubFile.reason}`, true); return 2; }
  let envelope;
  try { envelope = JSON.parse(dsseFile.content); }
  catch (err) { const r = { verified: false, ok: false, status: 'invalid', reason: `Invalid DSSE JSON: ${err.message}` }; emit(opts.json, r, `[gatetest-notices] INVALID: ${r.reason}`, true); return 1; }
  const res = verifyThirdPartyNoticesDsse(envelope, pubFile.content);
  const tag = res.verified ? 'VERIFIED' : (res.status === 'not-checked' ? 'NOT CHECKED' : 'INVALID');
  emit(opts.json, res, `[gatetest-notices] ${tag}: ${res.reason}`, !res.verified);
  return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) { process.stderr.write(`[gatetest-notices] ${opts.error}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) return runVerify(opts);
  if (!opts.sbom) { process.stderr.write(`[gatetest-notices] Missing required --sbom <sbom.cdx.json>\n${USAGE}\n`); return 2; }
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyRes = readRegularFileNoFollow(opts.signKey, 64 * 1024);
    if (!keyRes.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: keyRes.reason }, `[gatetest-notices] NOT CHECKED: ${keyRes.reason}`, true); return 2; }
    privateKeyPem = keyRes.content;
  }
  const result = generateNoticesFromSbomFile(opts.sbom, { product: opts.product, failOnStrongCopyleft: opts.failOnCopyleft, privateKeyPem });
  if (result.verdict === 'NOT CHECKED') { emit(opts.json, result, `[gatetest-notices] NOT CHECKED: ${result.reason}`, true); return 2; }
  let writtenFiles = [];
  if (opts.out) {
    const w = writeThirdPartyNotices(result, opts.out);
    if (!w.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: w.reason }, `[gatetest-notices] NOT CHECKED: ${w.reason}`, true); return 2; }
    writtenFiles = w.files;
  }
  if (opts.json) {
    const a = result.attributionJson;
    emit(true, { verdict: result.verdict, exitCode: result.exitCode, product: a.product, componentCount: a.componentCount, byCategory: a.byCategory, bySpdx: a.bySpdx, noticesDigestSha256: a.noticesDigestSha256, signed: Boolean(result.dsse), writtenFiles, attributionJson: a, ...(result.dsse ? { dsse: result.dsse } : {}) }, '');
  } else if (opts.out) {
    process.stdout.write(`[gatetest-notices] ${result.verdict} (${result.attributionJson.componentCount} components, sha256=${result.attributionJson.noticesDigestSha256})\n${writtenFiles.map((f) => `  wrote ${f}`).join('\n')}\n`);
  } else process.stdout.write(result.noticesMarkdown);
  return result.exitCode;
}

process.exit(main());
