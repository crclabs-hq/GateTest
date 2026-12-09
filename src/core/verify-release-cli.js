'use strict';
/**
 * ADR-015 section 4 (GT-S.19): `gatetest verify-release` CLI front door.
 * Verifies a signed release bundle (SHA256SUMS + detached Ed25519 signature +
 * covered artifacts + CycloneDX SBOM) with fail-closed symlink/size/key guards
 * and three-state exit codes: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED / usage error.
 */
const fs = require('fs');
const path = require('path');
const { parseSha256SumsManifest, verifyReleaseBundle, isSafeRelPath } = require('./release-integrity-verifier');

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_KEY_SIG_BYTES = 64 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const PRIVATE_KEY_MARKER_RE = /PRIVATE KEY/i;
const SBOM_FILE_RE = /(?:^|\/)(?:bom|sbom|[^/]*cyclonedx[^/]*|[^/]*\.cdx)\.json$/i;
const VALUE_FLAGS = new Set(['dir', 'sums', 'sig', 'pubkey', 'sbom']);

const USAGE = [
  'Usage: gatetest verify-release --pubkey <pem> [options]',
  '  --pubkey <path>   Ed25519 public key PEM file (required; private keys refused)',
  '  --dir <path>      Release directory (default: dirname of --sums or cwd)',
  '  --sums <path>     SHA256SUMS manifest path (default: <dir>/SHA256SUMS)',
  '  --sig <path>      Detached base64 Ed25519 signature (default: <sums>.sig)',
  '  --sbom <path>     Optional CycloneDX SBOM path (default: auto-discovered in SHA256SUMS)',
  '  --json            Emit machine-readable JSON output on stdout',
  '  -h, --help        Show this help text (exit codes: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED)',
].join('\n');

const issue = (code, severity, file, message) => ({ code, severity, path: file || null, message });
const exitCodeFor = (status) => (status === 'PASSED' ? 0 : (status === 'BLOCKED' ? 1 : 2));
const overallStatus = (list) => (list.some((v) => v.severity === 'BLOCKED') ? 'BLOCKED' : (list.some((v) => v.severity === 'NOT CHECKED') ? 'NOT CHECKED' : 'PASSED'));
const errText = (err) => (err && err.code ? `${err.code}: ${err.message}` : String(err));

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = { dir: null, sums: null, sig: null, pubkey: null, sbom: null, json: false, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token === '--help' || token === '-h') { opts.help = true; continue; }
    if (token === '--json') { opts.json = true; continue; }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = eq > 0 ? token.slice(2, eq) : token.slice(2);
      if (!VALUE_FLAGS.has(key)) throw new RangeError(`Unknown option "${token}"`);
      const val = eq > 0 ? token.slice(eq + 1) : args[++i];
      if (typeof val !== 'string' || !val || (eq < 0 && val.startsWith('-'))) throw new RangeError(`--${key} requires a value`);
      opts[key] = val;
      continue;
    }
    throw new RangeError(token.startsWith('-') ? `Unknown option "${token}"` : `Unexpected argument "${token}"`);
  }
  return opts;
}

function readBoundedFileNoFollow(filePath, maxBytes, label) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, status: 'BLOCKED', code: 'input-not-regular-file', message: `${label} must be a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, status: 'BLOCKED', code: 'input-too-large', message: `${label} exceeds ${maxBytes} byte limit: ${filePath}` };
    const chunks = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1));
    for (;;) {
      const n = fs.readSync(fd, scratch, 0, scratch.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, status: 'BLOCKED', code: 'input-too-large', message: `${label} exceeds ${maxBytes} byte limit: ${filePath}` };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return { ok: true, buf: Buffer.concat(chunks, total) };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, status: 'BLOCKED', code: 'symlink-rejected', message: `Refusing symlink for ${label}: ${filePath}` };
    return { ok: false, status: 'NOT CHECKED', code: 'input-unreadable', enoent: Boolean(err && err.code === 'ENOENT'), message: `Cannot read ${label} (${filePath}): ${errText(err)}` };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function resolveReleaseDir(dirPath) {
  let st;
  try { st = fs.lstatSync(dirPath); } catch (err) { return { ok: false, status: 'NOT CHECKED', code: 'dir-unreadable', message: `Cannot access --dir (${dirPath}): ${errText(err)}` }; }
  if (st.isSymbolicLink()) return { ok: false, status: 'BLOCKED', code: 'symlink-rejected', message: `Refusing symlink for --dir: ${dirPath}` };
  if (!st.isDirectory()) return { ok: false, status: 'NOT CHECKED', code: 'dir-not-directory', message: `--dir is not a directory: ${dirPath}` };
  try { return { ok: true, realDir: fs.realpathSync(dirPath) }; } catch (err) { return { ok: false, status: 'NOT CHECKED', code: 'dir-unreadable', message: `Cannot resolve --dir (${dirPath}): ${errText(err)}` }; }
}

function inspectArtifactUnderDir(realDir, relPath) {
  const parts = relPath.split('/');
  let cur = realDir;
  let finalStat = null;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try { st = fs.lstatSync(cur); } catch (err) { return err && err.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'unreadable', reason: errText(err) }; }
    if (st.isSymbolicLink()) return { kind: 'blocked', code: 'artifact-symlink', message: `Refusing symlink in artifact path: ${relPath}` };
    if (i < parts.length - 1 && !st.isDirectory()) return { kind: 'missing' };
    if (i === parts.length - 1 && !st.isFile()) return { kind: 'blocked', code: 'artifact-not-regular-file', message: `Artifact is not a regular file: ${relPath}` };
    if (i === parts.length - 1) finalStat = st;
  }
  let realTarget;
  try { realTarget = fs.realpathSync(cur); } catch (err) { return { kind: 'unreadable', reason: errText(err) }; }
  if (realTarget !== realDir && !realTarget.startsWith(`${realDir}${path.sep}`)) return { kind: 'blocked', code: 'artifact-escapes-dir', message: `Artifact escapes release directory: ${relPath}` };
  return { kind: 'ok', filePath: realTarget, size: finalStat ? finalStat.size : 0 };
}

function pathExistsNoFollow(p) {
  try { fs.lstatSync(p); return true; } catch { return false; } // error-ok: existence probe without following symlinks
}

function loadExplicitSbom(rawSbom, realDir, cwd, entries) {
  const inDir = path.resolve(realDir, rawSbom);
  const inCwd = path.resolve(cwd, rawSbom);
  const candidate = path.resolve(path.isAbsolute(rawSbom) ? rawSbom : (pathExistsNoFollow(inDir) ? inDir : (pathExistsNoFollow(inCwd) ? inCwd : inDir)));
  const sbomRead = readBoundedFileNoFollow(candidate, MAX_MANIFEST_BYTES, '--sbom');
  if (!sbomRead.ok) {
    const normRel = rawSbom.replace(/\\/g, '/').replace(/^\.\//, '');
    if (sbomRead.enoent && entries.some((e) => e.path === normRel)) return { ok: true, sbomRelPath: normRel };
    return { ok: false, status: sbomRead.status, violation: issue(sbomRead.code, sbomRead.status, candidate, sbomRead.message) };
  }
  const dirPrefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
  let sbomRelPath;
  if (candidate.startsWith(dirPrefix)) {
    const rawRel = path.relative(realDir, candidate).split(path.sep).join('/');
    if (isSafeRelPath(rawRel)) {
      const check = inspectArtifactUnderDir(realDir, rawRel);
      if (check.kind === 'blocked') return { ok: false, status: 'BLOCKED', violation: issue(check.code, 'BLOCKED', rawRel, check.message) };
    }
  }
  const realSbom = fs.realpathSync(candidate);
  if (realSbom.startsWith(dirPrefix)) {
    const rel = path.relative(realDir, realSbom).split(path.sep).join('/');
    if (isSafeRelPath(rel)) sbomRelPath = rel;
  }
  return { ok: true, sbomBuf: sbomRead.buf, sbomRelPath };
}

function runVerifyRelease(options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const dirPath = options.dir ? path.resolve(cwd, options.dir) : (options.sums ? path.dirname(path.resolve(cwd, options.sums)) : cwd);
  const sumsPath = options.sums ? path.resolve(cwd, options.sums) : path.join(dirPath, 'SHA256SUMS');
  const sigPath = options.sig ? path.resolve(cwd, options.sig) : `${sumsPath}.sig`;
  const pubkeyPath = options.pubkey ? path.resolve(cwd, options.pubkey) : null;
  const finish = (status, violations, extra = {}) => ({
    ok: status === 'PASSED', status, exitCode: exitCodeFor(status), dir: dirPath, sumsPath, sigPath, pubkeyPath,
    signatureVerified: false, entriesChecked: 0, entriesTotal: 0, sbomPath: null, sbomComponents: 0, violations, ...extra,
  });

  if (!pubkeyPath) return finish('NOT CHECKED', [issue('pubkey-required', 'NOT CHECKED', null, '--pubkey <path> is required')]);
  const pubRead = readBoundedFileNoFollow(pubkeyPath, MAX_KEY_SIG_BYTES, '--pubkey');
  if (!pubRead.ok) return finish(pubRead.status, [issue(pubRead.code, pubRead.status, pubkeyPath, pubRead.message)]);
  const publicKeyPem = pubRead.buf.toString('utf8');
  if (PRIVATE_KEY_MARKER_RE.test(publicKeyPem)) return finish('BLOCKED', [issue('verifier-refuses-private-key', 'BLOCKED', pubkeyPath, 'Signing private keys are refused by --pubkey')]);
  const dirRes = resolveReleaseDir(dirPath);
  if (!dirRes.ok) return finish(dirRes.status, [issue(dirRes.code, dirRes.status, dirPath, dirRes.message)]);
  const sumsRead = readBoundedFileNoFollow(sumsPath, MAX_MANIFEST_BYTES, '--sums');
  if (!sumsRead.ok) return finish(sumsRead.status, [issue(sumsRead.code, sumsRead.status, sumsPath, sumsRead.message)]);
  const sigRead = readBoundedFileNoFollow(sigPath, MAX_KEY_SIG_BYTES, '--sig');
  if (!sigRead.ok) return finish(sigRead.status, [issue(sigRead.code, sigRead.status, sigPath, sigRead.message)]);
  const manifestText = sumsRead.buf.toString('utf8');
  const signatureBase64 = sigRead.buf.toString('utf8');
  const parsed = parseSha256SumsManifest(manifestText);
  const actualFiles = new Map();
  const preViolations = [];
  const blockedPaths = new Set();
  for (const entry of parsed.entries) {
    const check = inspectArtifactUnderDir(dirRes.realDir, entry.path);
    if (check.kind === 'ok') {
      if (SBOM_FILE_RE.test(entry.path) && check.size > MAX_MANIFEST_BYTES) {
        blockedPaths.add(entry.path);
        preViolations.push(issue('input-too-large', 'BLOCKED', entry.path, `SBOM exceeds ${MAX_MANIFEST_BYTES} byte limit: ${entry.path}`));
      } else actualFiles.set(entry.path, { filePath: check.filePath });
    } else if (check.kind === 'blocked') {
      blockedPaths.add(entry.path);
      preViolations.push(issue(check.code, 'BLOCKED', entry.path, check.message));
    } else if (check.kind === 'unreadable') actualFiles.set(entry.path, { unreadable: true });
  }

  let sbomOpts = {};
  if (options.sbom) {
    const loaded = loadExplicitSbom(String(options.sbom), dirRes.realDir, cwd, parsed.entries);
    if (!loaded.ok) return finish(loaded.status, [loaded.violation]);
    sbomOpts = { sbom: loaded.sbomBuf, sbomPath: loaded.sbomRelPath };
  }

  const bundle = verifyReleaseBundle({ manifestText, signatureBase64, publicKeyPem, actualFiles, ...sbomOpts });
  const violations = bundle.checksums.signatureVerified
    ? [...preViolations, ...bundle.violations.filter((v) => !(v.code === 'missing-artifact' && blockedPaths.has(v.path)))]
    : bundle.violations;
  return finish(overallStatus(violations), violations, {
    signatureVerified: bundle.checksums.signatureVerified, entriesChecked: bundle.checksums.verifiedCount,
    entriesTotal: bundle.checksums.entries.length, sbomPath: bundle.sbomPath || null,
    sbomComponents: bundle.sbom ? bundle.sbom.componentCount : 0,
  });
}

function formatText(res) {
  const first = res.violations[0];
  const header = res.entriesTotal > 0 || res.ok
    ? `[GateTest] verify-release: ${res.status} (${res.entriesChecked}/${res.entriesTotal} artifacts verified${res.sbomPath ? `, SBOM ${res.sbomPath} (${res.sbomComponents} components)` : ''})`
    : `[GateTest] verify-release: ${res.status}${first ? `: ${first.message}` : ''}`;
  return `${[header, ...res.violations.map((v) => `  - [${v.severity}] ${v.code}${v.path ? ` (${v.path})` : ''}: ${v.message}`)].join('\n')}\n`;
}

async function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const wantJson = Array.isArray(argv) && argv.includes('--json');
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    if (wantJson) stdout.write(`${JSON.stringify({ ok: false, status: 'NOT CHECKED', exitCode: 2, sbomPath: null, entriesChecked: 0, entriesTotal: 0, violations: [issue('usage-error', 'NOT CHECKED', null, err.message)] }, null, 2)}\n`);
    else stderr.write(`[GateTest] verify-release: NOT CHECKED: ${err.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) { stdout.write(`${USAGE}\n`); return 0; }
  const res = runVerifyRelease({ ...opts, cwd: io.cwd });
  if (opts.json) stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  else (res.ok ? stdout : stderr).write(formatText(res));
  return res.exitCode;
}

module.exports = { main, parseArgs, runVerifyRelease, USAGE };
