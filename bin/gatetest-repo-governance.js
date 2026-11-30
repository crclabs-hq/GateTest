#!/usr/bin/env node
'use strict';

/** Offline Sovereign Repository Governance Auditor CLI (`gatetest-repo-governance`). */

const { auditRepoGovernance, toSarif, verifyRepoGovernanceEnvelope, readRegularNoFollow, writeAtomicNoFollow } = require('../src/core/repo-governance-auditor');

const USAGE = [
  'Usage: gatetest-repo-governance [--dir <path>] [--branch-protection <json>] [--strict]',
  '         [--require-signed-commits] [--sign-key <pem>] [--out <path>] [--sarif <path>] [--json]',
  '       gatetest-repo-governance --verify <envelope> --pubkey <pem> [--json]',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/tampered, 2=NOT CHECKED/invalid args/symlink refusal',
].join('\n');

const VALUE_MAP = { '--dir': 'dir', '--branch-protection': 'branchProtectionPath', '--sign-key': 'signKey', '--out': 'out', '--sarif': 'sarif', '--verify': 'verify', '--pubkey': 'pubkey' };
const BOOL_MAP = { '--strict': 'strict', '--require-signed-commits': 'requireSignedCommits', '--json': 'json', '--help': 'help', '-h': 'help' };

function parseArgs(argv) {
  const opts = { dir: '.', strict: false, requireSignedCommits: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (Object.prototype.hasOwnProperty.call(BOOL_MAP, a)) { opts[BOOL_MAP[a]] = true; continue; }
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (Object.prototype.hasOwnProperty.call(VALUE_MAP, flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      opts[VALUE_MAP[flag]] = val; continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    if (opts.verify) {
      if (!opts.pubkey) { process.stderr.write(`--pubkey is required with --verify\n${USAGE}\n`); return 2; }
      const envRead = readRegularNoFollow(opts.verify);
      if (!envRead.ok) { process.stderr.write(`Cannot read --verify: ${envRead.reason}\n`); return 2; }
      const pubRead = readRegularNoFollow(opts.pubkey);
      if (!pubRead.ok) { process.stderr.write(`Cannot read --pubkey: ${pubRead.reason}\n`); return 2; }
      let parsed;
      try { parsed = JSON.parse(envRead.content); } catch (err) {
        const out = { verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` };
        process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : `INVALID: ${out.reason}\n`); return 1;
      }
      const res = verifyRepoGovernanceEnvelope(parsed && parsed.dsse && !parsed.payloadType ? parsed.dsse : parsed, pubRead.content);
      process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}\n`);
      return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
    }
    let privateKeyPem = null;
    if (opts.signKey) {
      const keyRead = readRegularNoFollow(opts.signKey);
      if (!keyRead.ok) { process.stderr.write(`Cannot read --sign-key: ${keyRead.reason}\n`); return 2; }
      privateKeyPem = keyRead.content;
    }
    const report = auditRepoGovernance(opts.dir, {
      branchProtectionPath: opts.branchProtectionPath, strict: opts.strict,
      requireSignedCommits: opts.requireSignedCommits, privateKeyPem,
    });
    if (opts.out) writeAtomicNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    if (opts.sarif) writeAtomicNoFollow(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : report.markdown);
    return report.exitCode;
  } catch (err) {
    process.stderr.write(`gatetest-repo-governance error: ${err && err.message ? err.message : String(err)}\n`); return 2;
  }
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
