#!/usr/bin/env node
'use strict';

/**
 * Offline break-glass deploy verifier and rollback planner CLI (GT-3.9).
 *
 * Wraps src/core/break-glass-deploy-verify.js with strict three-state exit codes:
 *   0 = PASSED       (bundle verified / LKG selected / switch plan ready)
 *   1 = BLOCKED      (tampered bundle, bad signature, unsafe path, or no eligible LKG)
 *   2 = NOT CHECKED  (missing files, missing inputs, unreadable path, or bad CLI usage)
 *
 * Zero network calls, zero third-party dependencies, zero uncatalogued env reads.
 */

const fs = require('node:fs');
const {
  STATUS,
  verifyOfflineDeployBundle,
  selectLastKnownGoodRelease,
  buildBreakGlassSwitchPlan,
} = require('../../src/core/break-glass-deploy-verify');

const EXIT = Object.freeze({ PASSED: 0, BLOCKED: 1, NOT_CHECKED: 2 });
const MAX_TEXT_BYTES = 1024 * 1024;
const PARENT_ESCAPE_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

function statusToExit(status) {
  if (status === STATUS.PASSED) return EXIT.PASSED;
  if (status === STATUS.BLOCKED) return EXIT.BLOCKED;
  return EXIT.NOT_CHECKED;
}

function readBoundedTextFile(filePath, maxBytes = MAX_TEXT_BYTES) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    return { ok: false, status: STATUS.NOT_CHECKED, reason: 'missing_path' };
  }
  if (filePath.includes('\0') || /[\r\n]/.test(filePath) || PARENT_ESCAPE_RE.test(filePath)) {
    return { ok: false, status: STATUS.BLOCKED, reason: 'unsafe_path' };
  }
  let fd;
  try {
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_FS';
    const isLink = code === 'ELOOP' || code === 'EMLINK';
    return {
      ok: false,
      status: isLink ? STATUS.BLOCKED : STATUS.NOT_CHECKED,
      reason: isLink ? 'symlink_not_allowed' : 'unreadable_file',
      code,
    };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, status: STATUS.NOT_CHECKED, reason: 'not_regular_file' };
    if (stat.size > maxBytes) return { ok: false, status: STATUS.BLOCKED, reason: 'file_too_large' };
    const chunks = [];
    const buf = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 1), 65536));
    let total = 0;
    let n = 0;
    do {
      n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n > 0) {
        total += n;
        if (total > maxBytes) return { ok: false, status: STATUS.BLOCKED, reason: 'file_too_large' };
        chunks.push(Buffer.from(buf.subarray(0, n)));
      }
    } while (n > 0);
    return { ok: true, text: Buffer.concat(chunks, total).toString('utf8') };
  } catch (err) {
    return { ok: false, status: STATUS.NOT_CHECKED, reason: 'read_failed', code: err && err.code };
  } finally {
    fs.closeSync(fd);
  }
}

function usageText() {
  return [
    'Usage: node scripts/ops/break-glass-deploy-verify.js [verify|select-lkg|plan-switch] [options]',
    '',
    'Commands:',
    '  verify       Verify an offline release bundle, manifest, SHA-256, and optional Ed25519 signature (default)',
    '               --bundle <path> --manifest <path> [--expected-sha256 <hex>]',
    '               [--public-key-file <path>] [--signature-file <path> | --signature <base64>]',
    '               [--require-signature]',
    '  select-lkg   Select the newest verified, healthy, non-expired rollback release from local JSON inventory',
    '               --releases-file <path> [--current-release <id>] [--max-age-days <n>] [--now <iso>]',
    '  plan-switch  Emit an atomic ln -sfn + mv -Tf symlink switch plan inside --releases-dir',
    '               (--target-release <id|path> | --releases-file <path> [--current-release <id>])',
    '               --releases-dir <abs-path> --current-symlink <abs-path>',
    '',
    'Common options:',
    '  --json       Emit machine-readable JSON output',
    '  -h, --help   Print this help text and exit 0',
    '',
    'Exit codes: 0 = PASSED | 1 = BLOCKED | 2 = NOT CHECKED (or usage error)',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    command: 'verify',
    bundlePath: null,
    manifestPath: null,
    expectedSha256: null,
    publicKeyFile: null,
    signatureFile: null,
    signatureBase64: null,
    requireSignature: false,
    releasesFile: null,
    currentReleaseId: null,
    maxAgeDays: undefined,
    now: undefined,
    targetRelease: null,
    releasesDir: null,
    currentSymlinkPath: null,
    json: false,
    help: false,
  };
  let idx = 0;
  if (argv[0] && ['verify', 'select-lkg', 'plan-switch'].includes(argv[0])) {
    opts.command = argv[0];
    idx = 1;
  }
  const valueOf = (flag, inlineVal) => {
    if (inlineVal !== null) {
      if (inlineVal === '') throw new Error(`${flag} requires a value`);
      return inlineVal;
    }
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} requires a value`);
    idx += 1;
    return next;
  };
  const assertNoInlineValue = (flag, inlineVal) => {
    if (inlineVal !== null) throw new Error(`${flag} does not accept a value`);
  };
  for (; idx < argv.length; idx += 1) {
    const raw = argv[idx];
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineVal = eq >= 0 ? raw.slice(eq + 1) : null;
    if (flag === '--help' || flag === '-h') { assertNoInlineValue(flag, inlineVal); opts.help = true; }
    else if (flag === '--json') { assertNoInlineValue(flag, inlineVal); opts.json = true; }
    else if (flag === '--require-signature') { assertNoInlineValue(flag, inlineVal); opts.requireSignature = true; }
    else if (flag === '--bundle') opts.bundlePath = valueOf(flag, inlineVal);
    else if (flag === '--manifest') opts.manifestPath = valueOf(flag, inlineVal);
    else if (flag === '--expected-sha256') opts.expectedSha256 = valueOf(flag, inlineVal);
    else if (flag === '--public-key-file') opts.publicKeyFile = valueOf(flag, inlineVal);
    else if (flag === '--signature-file') opts.signatureFile = valueOf(flag, inlineVal);
    else if (flag === '--signature') opts.signatureBase64 = valueOf(flag, inlineVal);
    else if (flag === '--releases-file') opts.releasesFile = valueOf(flag, inlineVal);
    else if (flag === '--current-release') opts.currentReleaseId = valueOf(flag, inlineVal);
    else if (flag === '--max-age-days') opts.maxAgeDays = Number(valueOf(flag, inlineVal));
    else if (flag === '--now') opts.now = valueOf(flag, inlineVal);
    else if (flag === '--target-release') opts.targetRelease = valueOf(flag, inlineVal);
    else if (flag === '--releases-dir') opts.releasesDir = valueOf(flag, inlineVal);
    else if (flag === '--current-symlink') opts.currentSymlinkPath = valueOf(flag, inlineVal);
    else throw new Error(`Unknown argument: ${raw}`);
  }
  return opts;
}

function runVerifyCommand(opts) {
  let publicKeyPem;
  let signatureBase64 = opts.signatureBase64 || undefined;
  if (opts.publicKeyFile) {
    const k = readBoundedTextFile(opts.publicKeyFile, 64 * 1024);
    if (!k.ok) {
      return {
        command: 'verify',
        status: k.status,
        reason: `public_key_${k.reason}`,
        networkCallsRequired: 0,
        sha256: null,
        signatureVerified: false,
        metadata: null,
      };
    }
    publicKeyPem = k.text;
  }
  if (opts.signatureFile) {
    const s = readBoundedTextFile(opts.signatureFile, 16 * 1024);
    if (!s.ok) {
      return {
        command: 'verify',
        status: s.status,
        reason: `signature_${s.reason}`,
        networkCallsRequired: 0,
        sha256: null,
        signatureVerified: false,
        metadata: null,
      };
    }
    signatureBase64 = s.text.trim();
  }
  if (opts.requireSignature && (!publicKeyPem || !signatureBase64)) {
    return {
      command: 'verify',
      status: STATUS.BLOCKED,
      reason: 'signature_required',
      networkCallsRequired: 0,
      sha256: null,
      signatureVerified: false,
      metadata: null,
    };
  }
  const result = verifyOfflineDeployBundle({
    bundlePath: opts.bundlePath,
    manifestPath: opts.manifestPath,
    expectedSha256: opts.expectedSha256 || undefined,
    publicKeyPem,
    signatureBase64,
  });
  return { command: 'verify', ...result };
}

function loadReleasesFromFile(releasesFile) {
  const file = readBoundedTextFile(releasesFile, MAX_TEXT_BYTES);
  if (!file.ok) return { ok: false, status: file.status, reason: `releases_${file.reason}` };
  let parsed;
  try {
    parsed = JSON.parse(file.text);
  } catch (err) {
    return { ok: false, status: STATUS.BLOCKED, reason: 'invalid_releases_json', detail: err && err.message };
  }
  const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.releases) ? parsed.releases : null);
  if (!list) return { ok: false, status: STATUS.BLOCKED, reason: 'invalid_releases_schema' };
  return { ok: true, releases: list };
}

function runSelectLkgCommand(opts) {
  if (!opts.releasesFile) {
    return { command: 'select-lkg', status: STATUS.NOT_CHECKED, reason: 'missing_releases_file', release: null, rejected: [], networkCallsRequired: 0 };
  }
  const loaded = loadReleasesFromFile(opts.releasesFile);
  if (!loaded.ok) {
    return { command: 'select-lkg', status: loaded.status, reason: loaded.reason, release: null, rejected: [], networkCallsRequired: 0 };
  }
  const selectOpts = { currentReleaseId: opts.currentReleaseId };
  if (opts.maxAgeDays !== undefined) selectOpts.maxAgeDays = opts.maxAgeDays;
  if (opts.now !== undefined) selectOpts.now = opts.now;
  return { command: 'select-lkg', ...selectLastKnownGoodRelease(loaded.releases, selectOpts) };
}

function runPlanSwitchCommand(opts) {
  let targetRelease = opts.targetRelease;
  let selection = null;
  if (!targetRelease && opts.releasesFile) {
    selection = runSelectLkgCommand(opts);
    if (selection.status !== STATUS.PASSED) {
      return { command: 'plan-switch', status: selection.status, reason: selection.reason, networkCallsRequired: 0, steps: [], selection };
    }
    targetRelease = selection.release;
  }
  const plan = buildBreakGlassSwitchPlan({
    targetRelease,
    releasesDir: opts.releasesDir,
    currentSymlinkPath: opts.currentSymlinkPath,
  });
  return selection ? { command: 'plan-switch', ...plan, selection } : { command: 'plan-switch', ...plan };
}

function formatHuman(result) {
  const lines = [`BREAK-GLASS ${String(result.command || 'verify').toUpperCase()}: ${result.status} (${result.reason})`];
  if (result.sha256) lines.push(`  sha256: ${result.sha256}`);
  if (typeof result.signatureVerified === 'boolean') lines.push(`  signatureVerified: ${result.signatureVerified}`);
  if (result.metadata && result.metadata.commitSha) {
    lines.push(`  commit: ${result.metadata.commitSha} version=${result.metadata.version} node=${result.metadata.nodeVersion}`);
  }
  if (result.release && result.release.id) lines.push(`  selectedRelease: ${result.release.id}`);
  if (Array.isArray(result.steps) && result.steps.length > 0) {
    for (const step of result.steps) lines.push(`  step[${step.id}]: ${step.command}`);
  }
  return `${lines.join('\n')}\n`;
}

function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    io.stderr.write(`break-glass-deploy-verify: ${err.message}\n${usageText()}\n`);
    return EXIT.NOT_CHECKED;
  }
  if (opts.help) {
    io.stdout.write(`${usageText()}\n`);
    return EXIT.PASSED;
  }
  let result;
  if (opts.command === 'select-lkg') result = runSelectLkgCommand(opts);
  else if (opts.command === 'plan-switch') result = runPlanSwitchCommand(opts);
  else result = runVerifyCommand(opts);

  io.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : formatHuman(result));
  return statusToExit(result.status);
}

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}

module.exports = {
  EXIT,
  statusToExit,
  readBoundedTextFile,
  parseArgs,
  formatHuman,
  runCli,
};
