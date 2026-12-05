'use strict';

/**
 * GateTest Sovereign Audit Console — Static Zero-Server HTML Snapshot Exporter.
 * Reuses loadEvidence, renderDashboardHtml, and loadComplianceEvidence as the
 * single source of truth to emit a self-contained, zero-JS, zero-egress HTML
 * snapshot viewable on any static intranet portal without a localhost server.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { escapeHtml, canonicalJson, loadEvidence, renderDashboardHtml } = require('./sovereign-console');
const { loadComplianceEvidence } = require('./sovereign-console-compliance');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const STATIC_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'";
const SNAPSHOT_MODE_LABEL = 'Static Zero-Server Snapshot (Zero-Egress · No Localhost Required)';

function assertValidEvidenceDir(evidenceDir) {
  if (typeof evidenceDir !== 'string' || !evidenceDir.trim() || evidenceDir.includes('\0')) {
    throw new Error('buildConsoleSnapshot requires a valid evidenceDir string');
  }
  const resolved = path.resolve(evidenceDir.trim());
  let stat;
  try { stat = fs.statSync(resolved); }
  catch (err) { throw new Error(`Evidence directory unavailable "${resolved}": ${err.code || err.message}`); }
  if (!stat.isDirectory()) throw new Error(`Evidence path is not a directory: "${resolved}"`);
  return resolved;
}

function resolvePublicKeyPem(options) {
  if (typeof options.publicKeyPem === 'string' && options.publicKeyPem.trim()) return options.publicKeyPem;
  if (typeof options.publicKeyPath !== 'string' || !options.publicKeyPath.trim()) return null;
  const keyPath = path.resolve(options.publicKeyPath.trim());
  let fd;
  try { fd = fs.openSync(keyPath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw new Error(`Refusing symlink public key path via O_NOFOLLOW: ${keyPath}`);
    throw new Error(`Unable to open public key "${keyPath}": ${err.code || err.message}`);
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Public key path is not a regular file: ${keyPath}`);
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

function resolveTrustBundleOpts(options) {
  if (options.trustBundle) return { trustBundle: options.trustBundle };
  if (typeof options.trustBundlePath === 'string' && options.trustBundlePath.trim()) {
    return { trustBundlePath: path.resolve(options.trustBundlePath.trim()) };
  }
  return null;
}

function resolveGeneratedAt(generatedAt) {
  if (generatedAt === undefined || generatedAt === null || generatedAt === '') return new Date().toISOString();
  if (generatedAt instanceof Date) {
    if (Number.isNaN(generatedAt.getTime())) throw new Error('Invalid generatedAt Date');
    return generatedAt.toISOString();
  }
  if (typeof generatedAt === 'string' && generatedAt.trim()) return generatedAt.trim();
  throw new Error('generatedAt must be an ISO timestamp string or Date');
}

function injectStaticSnapshotChrome(baseHtml, isoTimestamp, evidenceDigest) {
  const safeTs = escapeHtml(isoTimestamp);
  const safeDigest = escapeHtml(evidenceDigest);
  const safeMode = escapeHtml(SNAPSHOT_MODE_LABEL);
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${STATIC_CSP}">`;
  const banner = `<section class="card" style="margin-bottom:20px" data-snapshot-mode="static">`
    + `<div class="label">Static Zero-Server Audit Snapshot</div>`
    + `<div class="muted">Mode: ${safeMode}</div>`
    + `<div class="muted">Snapshot Generated: ${safeTs} · Evidence Digest (SHA-256): <code>${safeDigest}</code></div>`
    + `</section>`;
  const footer = `<footer class="muted" style="margin-top:24px;padding-top:16px;border-top:1px solid #1e293b">`
    + `Mode: ${safeMode} · Snapshot Generated: ${safeTs} · Evidence Digest (SHA-256): ${safeDigest}</footer>`;

  let out = baseHtml.replace('<meta charset="utf-8">', `<meta charset="utf-8">${cspMeta}`);
  const headerClose = out.indexOf('</header>');
  if (headerClose !== -1) {
    const pos = headerClose + '</header>'.length;
    out = `${out.slice(0, pos)}\n  ${banner}${out.slice(pos)}`;
  }
  const mainClose = out.lastIndexOf('</main>');
  if (mainClose !== -1) out = `${out.slice(0, mainClose)}  ${footer}\n${out.slice(mainClose)}`;
  return out;
}

function assertSafeOutputTarget(targetPath) {
  let fd = null;
  try {
    fd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing snapshot output target: not a regular file (${targetPath})`);
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw new Error(`Refusing symlink snapshot output target via O_NOFOLLOW: ${targetPath}`);
    if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (fd !== null) fs.closeSync(fd); }
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) throw new Error(`Refusing symlink snapshot output target: ${targetPath}`);
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
}

/** Build a self-contained, zero-JS static HTML snapshot of the Sovereign Audit Console. */
function buildConsoleSnapshot(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedDir = assertValidEvidenceDir(opts.evidenceDir);
  const publicKeyPem = resolvePublicKeyPem(opts);
  const trustBundleOpts = resolveTrustBundleOpts(opts);
  const generatedAt = resolveGeneratedAt(opts.generatedAt);

  const evidence = loadEvidence(resolvedDir, publicKeyPem, trustBundleOpts);
  const compliance = loadComplianceEvidence(resolvedDir, publicKeyPem);
  const evidenceDigest = crypto.createHash('sha256')
    .update(canonicalJson({ evidence, compliance }), 'utf8')
    .digest('hex');

  const html = injectStaticSnapshotChrome(renderDashboardHtml(evidence, compliance), generatedAt, evidenceDigest);
  const htmlBuf = Buffer.from(html, 'utf8');
  const sha256 = crypto.createHash('sha256').update(htmlBuf).digest('hex');

  return {
    ok: true,
    verdict: evidence.verdict,
    overallComplianceStatus: compliance.overallStatus,
    html,
    sha256,
    evidenceDigest,
    generatedAt,
    bytes: htmlBuf.length,
    outFile: null,
    evidence,
    compliance,
  };
}

/** Atomically write a static Sovereign Audit Console HTML snapshot, refusing symlinks via O_NOFOLLOW. */
function writeConsoleSnapshot(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof opts.outFile !== 'string' || !opts.outFile.trim() || opts.outFile.includes('\0')) {
    throw new Error('writeConsoleSnapshot requires a valid outFile string');
  }
  const resolvedOut = path.resolve(opts.outFile.trim());
  const outDir = path.dirname(resolvedOut);
  fs.mkdirSync(outDir, { recursive: true });
  const realOutDir = fs.realpathSync(outDir);
  const targetPath = path.join(realOutDir, path.basename(resolvedOut));

  assertSafeOutputTarget(targetPath);
  const snapshot = buildConsoleSnapshot(opts);
  const payload = Buffer.from(snapshot.html, 'utf8');
  const tmpPath = path.join(realOutDir, `.gatetest-console-snapshot-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);

  let fd = null;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    let written = 0;
    while (written < payload.length) written += fs.writeSync(fd, payload, written, payload.length - written);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    assertSafeOutputTarget(targetPath);
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }

  return { ...snapshot, outFile: resolvedOut };
}

module.exports = { SNAPSHOT_MODE_LABEL, buildConsoleSnapshot, writeConsoleSnapshot };
