#!/usr/bin/env node
'use strict';
/**
 * ADR-015 section 4 (GT-S.19): Deterministic per-release integrity bundle generator.
 * Generates:
 *   - CycloneDX 1.6 JSON SBOM (`bom.cdx.json`) via canonical `src/core/sbom-cyclonedx.js`
 *   - Deterministic sorted `SHA256SUMS` covering all release artifacts + the SBOM
 *   - Optional detached Ed25519 signature (`SHA256SUMS.sig`) ONLY when an explicit
 *     operator/test signing key is supplied (fail-closed if requested without a key;
 *     never generates, embeds, or logs private key material).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { buildCycloneDx } = require('../../src/core/sbom-cyclonedx');
const {
  buildSha256SumsManifest, validateCycloneDxSbom, isSafeRelPath,
} = require('../../src/core/release-integrity-verifier');
const { validateSbomDocument } = require('../../src/core/sbom-ntia-validator');
const { readRegularFileNoFollow } = require('../../src/core/safe-fs');
const { writeFileAtomic } = require('../../src/core/atomic-write');

const DEFAULT_SBOM_FILENAME = 'bom.cdx.json';
const DEFAULT_SUMS_FILENAME = 'SHA256SUMS';
const DEFAULT_SIG_FILENAME = 'SHA256SUMS.sig';
const DEFAULT_DETERMINISTIC_TIMESTAMP = '1970-01-01T00:00:00.000Z';
const DEFAULT_KEY_ENV = 'GATETEST_RELEASE_SIGNING_KEY';
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
const MAX_KEY_BYTES = 64 * 1024;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const SBOM_FILE_RE = /(?:^|\/)(?:bom|sbom|[^/]*cyclonedx[^/]*|[^/]*\.cdx)\.json$/i;
const cmpCp = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

const USAGE = [
  'Usage: generate-release-integrity.js [options]',
  '  --dir <path>           Project root with package-lock.json (default: cwd)',
  '  --artifact-dir <path>  Directory of release artifacts to hash (default: --out-dir when set)',
  '  --artifact <path>      Explicit artifact file path (repeatable; relative to --artifact-dir/--dir)',
  '  --out-dir <path>       Output directory for bom.cdx.json & SHA256SUMS (default: --artifact-dir)',
  '  --sbom-name <rel>      SBOM filename in bundle (default: bom.cdx.json)',
  '  --timestamp <iso>      Explicit ISO-8601 timestamp (default: SOURCE_DATE_EPOCH or 1970-01-01T00:00:00.000Z)',
  '  --sign                 Sign SHA256SUMS with Ed25519 (fail-closed without --key or key env)',
  '  --key <path>           Path to Ed25519 PKCS#8 private key PEM (implies --sign)',
  '  --key-env <name>       Env var name holding Ed25519 private key PEM (default: GATETEST_RELEASE_SIGNING_KEY)',
  '  --json                 Emit machine-readable JSON summary on stdout',
  '  -h, --help             Show this help text',
].join('\n');

function codedError(message, code, status = 'BLOCKED') {
  return Object.assign(new Error(message), { code, status });
}

function resolveDeterministicTimestamp({ timestamp, env = process.env } = {}) {
  if (timestamp !== undefined && timestamp !== null && String(timestamp).trim() !== '') {
    const raw = String(timestamp).trim();
    if (!ISO_8601_RE.test(raw) || Number.isNaN(Date.parse(raw))) {
      throw codedError(`Invalid ISO-8601 timestamp: "${raw}"`, 'invalid-timestamp');
    }
    return raw;
  }
  const epochRaw = env && env.SOURCE_DATE_EPOCH !== undefined ? String(env.SOURCE_DATE_EPOCH).trim() : '';
  if (epochRaw !== '') {
    if (!/^\d+$/.test(epochRaw)) throw codedError(`Invalid SOURCE_DATE_EPOCH: "${epochRaw}"`, 'invalid-timestamp');
    const ms = Number(epochRaw) * 1000;
    if (!Number.isSafeInteger(ms) || Number.isNaN(new Date(ms).getTime())) {
      throw codedError(`Out-of-range SOURCE_DATE_EPOCH: "${epochRaw}"`, 'invalid-timestamp');
    }
    return new Date(ms).toISOString();
  }
  return DEFAULT_DETERMINISTIC_TIMESTAMP;
}

function loadSigningPrivateKey({ sign = false, privateKeyPem, privateKeyPath, keyEnv = DEFAULT_KEY_ENV, env = process.env } = {}) {
  const envVal = keyEnv && env && typeof env[keyEnv] === 'string' && env[keyEnv].trim() ? env[keyEnv] : null;
  const requested = Boolean(sign || privateKeyPem !== undefined || privateKeyPath !== undefined);
  if (!requested) return { requested: false, keyObj: null };
  let pem = null;
  if (privateKeyPem !== undefined) {
    if (privateKeyPem === null || String(privateKeyPem).trim() === '') {
      throw codedError('Provided Ed25519 privateKeyPem is empty', 'signing-key-missing');
    }
    pem = Buffer.isBuffer(privateKeyPem) ? privateKeyPem.toString('utf8') : String(privateKeyPem);
  } else if (privateKeyPath !== undefined) {
    if (privateKeyPath === null || String(privateKeyPath).trim() === '') {
      throw codedError('Provided Ed25519 privateKeyPath is empty', 'signing-key-missing');
    }
    const read = readRegularFileNoFollow(path.resolve(String(privateKeyPath)), MAX_KEY_BYTES);
    if (!read.ok) throw codedError(`Unable to read Ed25519 signing key (${privateKeyPath}): ${read.reason}`, 'signing-key-unreadable');
    pem = read.buffer.toString('utf8');
  } else if (envVal) {
    pem = envVal;
  } else {
    throw codedError(
      `Detached signing requested but no Ed25519 private key provided (supply --key <pem>, privateKeyPem, or ${keyEnv})`,
      'signing-key-missing',
    );
  }
  let keyObj;
  try { keyObj = crypto.createPrivateKey(pem); } catch (err) {
    throw codedError(`Invalid Ed25519 private key: ${err.message}`, 'signing-key-invalid');
  }
  if (keyObj.type !== 'private' || keyObj.asymmetricKeyType !== 'ed25519') {
    throw codedError('Signing key must be an Ed25519 private key', 'signing-key-invalid');
  }
  return { requested: true, keyObj };
}

function assertNonSymlinkDir(dirPath, label) {
  let st;
  try { st = fs.lstatSync(dirPath); } catch (err) {
    if (err && err.code === 'ENOENT') throw codedError(`${label} does not exist: ${dirPath}`, 'dir-missing', 'NOT CHECKED');
    throw codedError(`Cannot inspect ${label} (${dirPath}): ${err.message}`, 'dir-unreadable', 'NOT CHECKED');
  }
  if (st.isSymbolicLink()) throw codedError(`Refusing symlink for ${label}: ${dirPath}`, 'symlink-rejected');
  if (!st.isDirectory()) throw codedError(`${label} is not a directory: ${dirPath}`, 'dir-not-directory');
  return fs.realpathSync(dirPath);
}

function walkArtifactsDir(realRoot, excludeSet) {
  const out = [];
  const visit = (curDir, relPrefix) => {
    const dirents = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => cmpCp(a.name, b.name));
    for (const d of dirents) {
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (excludeSet.has(rel)) continue;
      const full = path.join(curDir, d.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) throw codedError(`Refusing symlink artifact: ${rel}`, 'artifact-symlink');
      if (st.isDirectory()) { visit(full, rel); continue; }
      if (!st.isFile()) throw codedError(`Refusing non-regular artifact: ${rel}`, 'artifact-not-regular-file');
      if (!isSafeRelPath(rel)) throw codedError(`Unsafe artifact relative path: ${rel}`, 'unsafe-artifact-path');
      out.push({ path: rel, filePath: full, rootDir: realRoot });
    }
  };
  visit(realRoot, '');
  return out;
}

function collectArtifactEntries({ artifactDir, artifacts, projectRoot, excludeRelPaths = new Set() }) {
  const entries = [];
  const seen = new Set();
  const addEntry = (entry) => {
    if (!isSafeRelPath(entry.path)) throw codedError(`Unsafe artifact relative path: ${String(entry.path)}`, 'unsafe-artifact-path');
    if (excludeRelPaths.has(entry.path)) throw codedError(`Artifact collides with generated release file: ${entry.path}`, 'artifact-name-collision');
    if (seen.has(entry.path)) throw codedError(`Duplicate artifact path: ${entry.path}`, 'duplicate-artifact-path');
    seen.add(entry.path);
    entries.push(entry);
  };
  if (Array.isArray(artifacts) && artifacts.length > 0) {
    const baseDir = artifactDir ? assertNonSymlinkDir(path.resolve(artifactDir), '--artifact-dir') : path.resolve(projectRoot);
    for (const item of artifacts) {
      if (typeof item === 'string') {
        const resolved = path.resolve(baseDir, item);
        const relRaw = path.relative(baseDir, resolved).split(path.sep).join('/');
        const rel = isSafeRelPath(relRaw) ? relRaw : path.basename(resolved);
        const read = readRegularFileNoFollow(resolved, MAX_ARTIFACT_BYTES);
        if (!read.ok) throw codedError(`Artifact "${item}" unreadable: ${read.reason}`, read.code === 'ELOOP' ? 'artifact-symlink' : 'artifact-unreadable');
        addEntry({ path: rel, filePath: resolved, buffer: read.buffer });
      } else if (item && typeof item === 'object') {
        if (item.content !== undefined) {
          const buf = Buffer.isBuffer(item.content) ? item.content : Buffer.from(String(item.content), 'utf8');
          addEntry({ path: item.path, buffer: buf });
        } else if (typeof item.filePath === 'string') {
          const resolved = path.resolve(baseDir, item.filePath);
          const read = readRegularFileNoFollow(resolved, MAX_ARTIFACT_BYTES);
          if (!read.ok) throw codedError(`Artifact "${item.path}" unreadable: ${read.reason}`, read.code === 'ELOOP' ? 'artifact-symlink' : 'artifact-unreadable');
          addEntry({ path: item.path, filePath: resolved, buffer: read.buffer });
        } else {
          throw codedError(`Invalid artifact descriptor for "${String(item.path)}"`, 'invalid-artifact');
        }
      } else {
        throw codedError('Each artifact entry must be a file path string or descriptor object', 'invalid-artifact');
      }
    }
  } else if (artifactDir) {
    const realArtifactDir = assertNonSymlinkDir(path.resolve(artifactDir), '--artifact-dir');
    for (const item of walkArtifactsDir(realArtifactDir, excludeRelPaths)) {
      const read = readRegularFileNoFollow(item.filePath, MAX_ARTIFACT_BYTES, realArtifactDir);
      if (!read.ok) throw codedError(`Artifact "${item.path}" unreadable: ${read.reason}`, 'artifact-unreadable');
      addEntry({ path: item.path, filePath: item.filePath, buffer: read.buffer });
    }
  }
  if (!entries.length) throw codedError('At least one release artifact is required (--artifact-dir or --artifact)', 'no-artifacts', 'NOT CHECKED');
  return entries.sort((a, b) => cmpCp(a.path, b.path));
}

function readToolVersion(projectRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    return pkg && typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : undefined;
  } catch { return undefined; } // error-ok: tool version is optional metadata
}

function generateReleaseIntegrity(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || process.cwd());
  const sbomFilename = options.sbomFilename || DEFAULT_SBOM_FILENAME;
  const sumsFilename = options.sumsFilename || DEFAULT_SUMS_FILENAME;
  const sigFilename = options.sigFilename || DEFAULT_SIG_FILENAME;
  for (const [label, rel] of [['sbomFilename', sbomFilename], ['sumsFilename', sumsFilename], ['sigFilename', sigFilename]]) {
    if (!isSafeRelPath(rel)) throw codedError(`Unsafe ${label}: ${String(rel)}`, 'unsafe-output-path');
  }
  if (new Set([sbomFilename, sumsFilename, sigFilename]).size !== 3) {
    throw codedError('sbomFilename, sumsFilename, and sigFilename must be distinct', 'output-name-collision');
  }
  if (!SBOM_FILE_RE.test(sbomFilename)) {
    throw codedError(`sbomFilename "${sbomFilename}" must match CycloneDX naming (e.g. bom.cdx.json or sbom.cdx.json)`, 'invalid-sbom-name');
  }
  const timestamp = resolveDeterministicTimestamp({ timestamp: options.timestamp, env: options.env });
  const signing = loadSigningPrivateKey({
    sign: options.sign,
    privateKeyPem: options.privateKeyPem,
    privateKeyPath: options.privateKeyPath,
    keyEnv: options.keyEnv,
    env: options.env,
  });

  const resolvedArtifactDir = options.artifactDir ? path.resolve(options.artifactDir) : null;
  const resolvedOutDir = options.outDir ? path.resolve(options.outDir) : resolvedArtifactDir;
  if (options.write !== false && !resolvedOutDir) {
    throw codedError('--out-dir or --artifact-dir is required when writing release bundle files', 'missing-out-dir', 'NOT CHECKED');
  }
  const excludeSet = new Set([sbomFilename, sumsFilename, sigFilename]);
  const artifactEntries = collectArtifactEntries({
    artifactDir: resolvedArtifactDir,
    artifacts: options.artifacts,
    projectRoot,
    excludeRelPaths: excludeSet,
  });

  const sbomRes = buildCycloneDx(projectRoot, {
    timestamp,
    version: options.toolVersion || readToolVersion(projectRoot),
    appName: options.appName,
    appVersion: options.appVersion,
  });
  if (sbomRes.status !== 'generated' || !sbomRes.bom) {
    throw codedError(`CycloneDX SBOM generation NOT CHECKED: ${sbomRes.reason || 'no supported lockfile'}`, 'sbom-not-checked', 'NOT CHECKED');
  }
  const sbomText = `${JSON.stringify(sbomRes.bom, null, 2)}\n`;
  const sbomBuf = Buffer.from(sbomText, 'utf8');

  const verifierCheck = validateCycloneDxSbom(sbomRes.bom, { requireHashes: options.requireHashes !== false });
  if (!verifierCheck.ok) {
    const first = verifierCheck.violations[0];
    throw codedError(`Generated SBOM failed release-integrity validation: ${first ? first.message : verifierCheck.status}`, 'sbom-validation-failed');
  }
  const ntiaCheck = validateSbomDocument(sbomText, sbomFilename);
  const ntiaErrors = ntiaCheck.findings.filter((f) => f.severity === 'error');
  if (ntiaErrors.length > 0) {
    throw codedError(`Generated SBOM failed NTIA/CycloneDX validation: ${ntiaErrors[0].message}`, 'sbom-ntia-failed');
  }

  const manifestEntries = new Map();
  for (const e of artifactEntries) manifestEntries.set(e.path, e.buffer);
  manifestEntries.set(sbomFilename, sbomBuf);
  const manifestText = buildSha256SumsManifest(manifestEntries);
  const signatureBase64 = signing.requested
    ? crypto.sign(null, Buffer.from(manifestText, 'utf8'), signing.keyObj).toString('base64')
    : null;

  let outRealDir = resolvedOutDir;
  if (options.write !== false) {
    let outExists = true;
    try { fs.lstatSync(resolvedOutDir); } catch (err) {
      if (err && err.code === 'ENOENT') outExists = false;
      else throw codedError(`Cannot inspect --out-dir (${resolvedOutDir}): ${err.message}`, 'dir-unreadable', 'NOT CHECKED');
    }
    if (!outExists) fs.mkdirSync(resolvedOutDir, { recursive: true });
    outRealDir = assertNonSymlinkDir(resolvedOutDir, '--out-dir');
    if (options.stageArtifacts !== false) {
      for (const e of artifactEntries) {
        const dest = path.join(outRealDir, e.path);
        let alreadyInPlace = false;
        if (e.filePath) {
          try {
            const st = fs.lstatSync(dest);
            alreadyInPlace = !st.isSymbolicLink() && st.isFile() && fs.realpathSync(dest) === fs.realpathSync(e.filePath);
          } catch { alreadyInPlace = false; } // error-ok: destination does not exist yet
        }
        if (!alreadyInPlace) {
          writeFileAtomic(dest, e.buffer, { mode: 0o644, ensureDir: true, realRoot: outRealDir, label: `artifact ${e.path}` });
        }
      }
    }
    writeFileAtomic(path.join(outRealDir, sbomFilename), sbomBuf, { mode: 0o644, ensureDir: true, realRoot: outRealDir, label: sbomFilename });
    writeFileAtomic(path.join(outRealDir, sumsFilename), Buffer.from(manifestText, 'utf8'), { mode: 0o644, ensureDir: true, realRoot: outRealDir, label: sumsFilename });
    if (signing.requested) {
      writeFileAtomic(path.join(outRealDir, sigFilename), Buffer.from(`${signatureBase64}\n`, 'utf8'), { mode: 0o644, ensureDir: true, realRoot: outRealDir, label: sigFilename });
    }
  }

  return {
    ok: true,
    status: 'PASSED',
    signed: signing.requested,
    signatureStatus: signing.requested ? 'SIGNED' : 'NOT CHECKED',
    outDir: outRealDir,
    sbomFilename,
    sbomPath: outRealDir ? path.join(outRealDir, sbomFilename) : null,
    sumsPath: outRealDir ? path.join(outRealDir, sumsFilename) : null,
    sigPath: outRealDir && signing.requested ? path.join(outRealDir, sigFilename) : null,
    timestamp,
    artifactCount: artifactEntries.length,
    manifestEntryCount: artifactEntries.length + 1,
    sbomComponentCount: sbomRes.bom.components.length,
    sbomParsedLockfiles: sbomRes.parsed,
    sbomNotCheckedLockfiles: sbomRes.notChecked,
    manifestText,
    sbomText,
    signatureBase64,
  };
}

function parseArgs(argv, cwd = process.cwd()) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    projectRoot: cwd, artifactDir: null, artifacts: [], outDir: null,
    sbomFilename: DEFAULT_SBOM_FILENAME, timestamp: undefined, sign: false,
    privateKeyPath: undefined, keyEnv: DEFAULT_KEY_ENV, json: false, help: false,
  };
  const VALUE_FLAGS = new Set(['dir', 'artifact-dir', 'artifact', 'out-dir', 'sbom-name', 'timestamp', 'key', 'key-env']);
  for (let i = 0; i < args.length; i += 1) {
    const token = String(args[i]);
    if (token === '-h' || token === '--help') { opts.help = true; continue; }
    if (token === '--json') { opts.json = true; continue; }
    if (token === '--sign') { opts.sign = true; continue; }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = eq > 0 ? token.slice(2, eq) : token.slice(2);
      if (!VALUE_FLAGS.has(key)) throw new RangeError(`Unknown option "${token}"`);
      const val = eq > 0 ? token.slice(eq + 1) : args[++i];
      if (typeof val !== 'string' || !val || (eq < 0 && val.startsWith('-'))) throw new RangeError(`--${key} requires a value`);
      if (key === 'dir') opts.projectRoot = val;
      else if (key === 'artifact-dir') opts.artifactDir = val;
      else if (key === 'artifact') opts.artifacts.push(val);
      else if (key === 'out-dir') opts.outDir = val;
      else if (key === 'sbom-name') opts.sbomFilename = val;
      else if (key === 'timestamp') opts.timestamp = val;
      else if (key === 'key') { opts.privateKeyPath = val; opts.sign = true; }
      else if (key === 'key-env') opts.keyEnv = val;
      continue;
    }
    throw new RangeError(token.startsWith('-') ? `Unknown option "${token}"` : `Unexpected argument "${token}"`);
  }
  return opts;
}

function main(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const wantJson = Array.isArray(argv) && argv.includes('--json');
  let opts;
  try { opts = parseArgs(argv, io.cwd || process.cwd()); } catch (err) {
    if (wantJson) stdout.write(`${JSON.stringify({ ok: false, status: 'NOT CHECKED', code: 'usage-error', message: err.message }, null, 2)}\n`);
    else stderr.write(`[GateTest] release-integrity: NOT CHECKED: ${err.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) { stdout.write(`${USAGE}\n`); return 0; }
  try {
    const res = generateReleaseIntegrity({ ...opts, env: io.env || process.env });
    const summary = { ...res };
    delete summary.manifestText;
    delete summary.sbomText;
    if (opts.json) stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    else stdout.write(`[GateTest] release-integrity: PASSED (${res.manifestEntryCount} SHA256SUMS entries, ${res.sbomComponentCount} SBOM components, signature: ${res.signatureStatus})\n`);
    return 0;
  } catch (err) {
    const status = err && err.status === 'NOT CHECKED' ? 'NOT CHECKED' : 'BLOCKED';
    const exitCode = status === 'NOT CHECKED' ? 2 : 1;
    if (opts.json) stdout.write(`${JSON.stringify({ ok: false, status, code: err.code || 'release-integrity-failed', message: err.message }, null, 2)}\n`);
    else stderr.write(`[GateTest] release-integrity: ${status}: ${err.message}\n`);
    return exitCode;
  }
}

module.exports = {
  generateReleaseIntegrity,
  resolveDeterministicTimestamp,
  loadSigningPrivateKey,
  collectArtifactEntries,
  parseArgs,
  main,
  DEFAULT_SBOM_FILENAME,
  DEFAULT_SUMS_FILENAME,
  DEFAULT_SIG_FILENAME,
  DEFAULT_DETERMINISTIC_TIMESTAMP,
  DEFAULT_KEY_ENV,
  USAGE,
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
