#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  certifyWordPressPlugin,
  verifyWordPressCertification,
  writeCertificationArtifacts,
} = require('../src/core/wp-release-certifier');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const USAGE = [
  'GateTest WordPress Release Security Certifier (offline, zero-egress)',
  '',
  'Usage:',
  '  gatetest-wp-certify --plugin-dir <dir> [--prev-dir <dir>] [--out <dir>] [--sign-key <priv.pem>] [--json]',
  '  gatetest-wp-certify --verify <dsse.json> --pubkey <pub.pem> [--json]',
  '  gatetest-wp-certify --help',
  '',
  'Exit codes: 0 PASSED/ADVISORY (or valid --verify), 1 BLOCKED (or invalid --verify), 2 NOT CHECKED / bad args.',
  '',
].join('\n');

function parseArgs(argv) {
  const opts = { json: false, help: false };
  const valueFlags = new Set(['plugin-dir', 'prev-dir', 'out', 'sign-key', 'verify', 'pubkey']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq !== -1 ? arg.slice(2, eq) : arg.slice(2);
      if (!valueFlags.has(name)) return { error: `Unknown flag "--${name}"` };
      const val = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
      if (!val || val.startsWith('--')) return { error: `Flag "--${name}" requires a value` };
      opts[name] = val;
      continue;
    }
    return { error: `Unexpected positional argument "${arg}"` };
  }
  return opts;
}

function readRegularNoFollow(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, error: `"${filePath}" is not a regular file` };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR';
    return { ok: false, error: `Failed to read "${filePath}" (${code}): ${err.message}` };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

function runWpCertifyCli(argv) {
  const flags = parseArgs(Array.isArray(argv) ? argv : []);
  if (flags.error) { process.stderr.write(`Error: ${flags.error}\n\n${USAGE}`); return 2; }
  if (flags.help) { process.stdout.write(USAGE); return 0; }

  if (flags.verify) {
    if (!flags.pubkey) { process.stderr.write('Error: --verify requires --pubkey <pub.pem>\n'); return 2; }
    const envRes = readRegularNoFollow(flags.verify);
    const keyRes = readRegularNoFollow(flags.pubkey);
    if (!envRes.ok || !keyRes.ok) { process.stderr.write(`Error: ${envRes.error || keyRes.error}\n`); return 2; }
    let envelope;
    try { envelope = JSON.parse(envRes.content); }
    catch (err) { process.stderr.write(`Error: invalid DSSE JSON: ${err.message}\n`); return 1; }
    const verified = verifyWordPressCertification(envelope, keyRes.content);
    process.stdout.write(flags.json ? `${JSON.stringify(verified, null, 2)}\n` : `${verified.verified ? 'VERIFIED' : 'INVALID'}: ${verified.reason}\n`);
    return verified.verified ? 0 : 1;
  }

  if (!flags['plugin-dir']) { process.stderr.write(`Error: --plugin-dir <dir> is required\n\n${USAGE}`); return 2; }

  let privateKeyPem;
  if (flags['sign-key']) {
    const keyRes = readRegularNoFollow(flags['sign-key']);
    if (!keyRes.ok) { process.stderr.write(`Error: ${keyRes.error}\n`); return 2; }
    privateKeyPem = keyRes.content;
  }

  let result;
  try {
    result = certifyWordPressPlugin(flags['plugin-dir'], { previousDir: flags['prev-dir'], privateKeyPem });
  } catch (err) {
    process.stderr.write(`Error: certification failed: ${err.message}\n`);
    return 2;
  }

  let artifacts = null;
  if (flags.out) {
    try { artifacts = writeCertificationArtifacts(result, flags.out); }
    catch (err) { process.stderr.write(`Error: failed to write artifacts: ${err.message}\n`); return 2; }
  }

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ ...result, artifacts }, null, 2)}\n`);
  } else {
    process.stdout.write(result.remediationMarkdown);
  }
  if (result.verdict === 'NOT CHECKED') return 2;
  return result.verdict === 'BLOCKED' ? 1 : 0;
}

if (require.main === module) {
  process.exitCode = runWpCertifyCli(process.argv.slice(2));
}

module.exports = { runWpCertifyCli };
