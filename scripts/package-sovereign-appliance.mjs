#!/usr/bin/env node
/**
 * GateTest Sovereign Air-Gap Appliance Bundle Packager & Offline Verifier.
 * Packages canonical zero-egress runtime files (deterministic POSIX sort,
 * WALK_EXCLUDES, O_NOFOLLOW + fstatSync + realpathSync containment), writes
 * SHA256SUMS + release-manifest.json + optional Ed25519 DSSE v1 envelope, and
 * verifies bundles offline (exit 0=PASSED, 1=BLOCKED, 2=NOT CHECKED).
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cmpCodepoints, collectOptionalFiles, collectTreeFiles, isContained, readFileNoFollow, resolveSourceDir, taggedError, toPosix, writeFileNoFollow,
} from './lib/appliance-source-fs.mjs';
import {
  APPLIANCE_PREDICATE_TYPE, capabilitiesDigest, safeHexEqual, sha256Hex, signManifestEnvelope, verifyManifestEnvelope,
} from './lib/appliance-attestation.mjs';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { isExcludedDir } = require('../src/core/walk-excludes');

export const SCHEMA_VERSION = '1.0.0';
export const APPLIANCE_VERSION = '3.0.0';
export { APPLIANCE_PREDICATE_TYPE };

const STATIC_FILES = Object.freeze(['package.json', 'bin/gatetest-sovereign.js', 'benchmarks/sovereign-suite-benchmark.mjs']);
const RULE_STANDING_LEDGER = 'website/app/data/rule-standing.json';
const CORE_LIB_DEPS = Object.freeze([
  { when: 'src/core/pr-comment-renderer.js', file: 'lib/pr-comment-budget.js' },
]);
const CLI_FILE_RE = /^gatetest-.+\.js$/;
const EXCLUDED_NON_AIRGAP_CLIS = new Set([
  'bin/gatetest-baseline.js',
  'bin/gatetest-label-ingest.js',
  'bin/gatetest-overview.js',
  'bin/gatetest-promote.js',
  'bin/gatetest-replay.js',
  'bin/gatetest-sweep.js',
]);
const UNBUNDLED_DEP_RE = /(?:require\(\s*['"]\.\.\/(?:lib\/|src\/(?!core\/))|path\.(?:join|resolve)\([^)]*['"](?:lib|scripts)['"])/;
const OPTIONAL_STATIC_FILES = Object.freeze([
  'docs/ops/sovereign-portal.md',
  'integrations/forgejo/sovereign-gate.yml', 'integrations/forgejo/sovereign-portal.yml',
  'integrations/github-actions/sovereign-gate.yml', 'integrations/github-actions/sovereign-portal.yml',
  'integrations/gitlab/sovereign-gate.gitlab-ci.yml', 'integrations/gitlab/sovereign-portal.gitlab-ci.yml',
]);
// Parser packages src/core/parse-index.js (and the ast-* modules) require at runtime. The bundle ships no
// node_modules, so these are vendored with their licences; a bundle without acorn reports
// parser_unavailable on every JS/TS file. typescript is only an optional peer dependency of the
// product and is deliberately NOT bundled (shipping it to customers is a new-dependency decision for
// the owner): the manifest always records it as not bundled and .ts/.tsx files report NOT CHECKED.
const VENDORED_PARSERS = Object.freeze([
  { name: 'acorn', required: true, files: ['package.json', 'LICENSE', 'dist/acorn.js', 'dist/acorn.mjs'] },
]);
const CODE_EXTS = new Set(['.js', '.json']);
const CONTROL_FILES = new Set(['SHA256SUMS', 'release-manifest.json', 'release-manifest.dsse.json']);
const SUM_LINE_RE = /^([0-9a-f]{64})  (.+)$/;

const isSafeRelPosix = (rel) => Boolean(rel) && !rel.startsWith('/') && !rel.includes('\\') && !rel.includes('\0') && !CONTROL_FILES.has(rel) && !rel.split('/').some((seg) => !seg || seg === '.' || seg === '..');

export function summarizeApplianceCapabilities(files) {
  const sorted = [...new Set((Array.isArray(files) ? files : []).map((f) => (typeof f === 'string' ? f : f && f.path)).filter(Boolean))].sort(cmpCodepoints);
  const includedBinaries = sorted.filter((p) => p.startsWith('bin/'));
  const cliInventory = includedBinaries.map((p) => path.posix.basename(p, '.js'));
  const packSet = new Set();
  for (const p of sorted) {
    if (p.startsWith('packs/') && p.endsWith('/pack.json')) {
      const segs = p.split('/');
      if (segs.length === 3 && segs[1] !== '_sdk') packSet.add(segs[1]);
    }
  }
  const includedPacks = [...packSet].sort(cmpCodepoints);
  return {
    applianceVersion: APPLIANCE_VERSION, includedBinaries, includedPacks,
    includedBenchmarks: sorted.filter((p) => p.startsWith('benchmarks/')),
    includedTemplates: sorted.filter((p) => p.startsWith('integrations/')),
    includedDocs: sorted.filter((p) => p.startsWith('docs/')),
    binaryCount: includedBinaries.length, cliCount: cliInventory.length, packCount: includedPacks.length,
    cliInventory, packInventory: [...includedPacks],
  };
}

function collectOfflineClis(rootReal) {
  const binReal = resolveSourceDir(rootReal, 'bin', true);
  const collected = [];
  for (const ent of fs.readdirSync(binReal, { withFileTypes: true }).sort((a, b) => cmpCodepoints(a.name, b.name))) {
    const full = path.join(binReal, ent.name);
    if (ent.isSymbolicLink()) throw taggedError(`Symlink not permitted in source tree: ${full}`, { code: 'ELOOP' });
    const rel = `bin/${ent.name}`;
    if (!ent.isFile() || !CLI_FILE_RE.test(ent.name) || EXCLUDED_NON_AIRGAP_CLIS.has(rel)) continue;
    const { buf, mode } = readFileNoFollow(full, rootReal);
    if ((mode & 0o111) !== 0 && !UNBUNDLED_DEP_RE.test(buf.toString('utf8'))) collected.push(rel);
  }
  return collected;
}

function collectCommercialPacks(rootReal) {
  const packsReal = resolveSourceDir(rootReal, 'packs', false);
  if (!packsReal) return [];
  const collected = [...collectTreeFiles(rootReal, 'packs/_sdk', CODE_EXTS, false)];
  for (const ent of fs.readdirSync(packsReal, { withFileTypes: true }).sort((a, b) => cmpCodepoints(a.name, b.name))) {
    const full = path.join(packsReal, ent.name);
    if (ent.isSymbolicLink()) throw taggedError(`Symlink not permitted in source tree: ${full}`, { code: 'ELOOP' });
    if (!ent.isDirectory() || ent.name === '_sdk' || isExcludedDir(ent.name)) continue;
    const packReal = fs.realpathSync(full);
    if (!isContained(rootReal, packReal)) throw taggedError(`Directory escapes source root: ${full}`, { code: 'EESCAPE' });
    let manifestRead;
    try { manifestRead = readFileNoFollow(path.join(packReal, 'pack.json'), rootReal); readFileNoFollow(path.join(packReal, 'index.js'), rootReal); } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    let meta;
    try { meta = JSON.parse(manifestRead.buf.toString('utf8')); } catch (err) { throw taggedError(`Invalid JSON in packs/${ent.name}/pack.json: ${err.message}`, { code: 'EINVALIDPACK', exitCode: 1 }); }
    if (!meta || typeof meta !== 'object' || meta.id !== ent.name) throw taggedError(`Pack manifest id mismatch in packs/${ent.name}/pack.json`, { code: 'EINVALIDPACK', exitCode: 1 });
    collected.push(...collectTreeFiles(rootReal, `packs/${ent.name}`, CODE_EXTS, true));
  }
  return collected;
}

function collectVendoredParsers(sourceReal, engineBundled) {
  const entries = new Map();
  const packages = [];
  for (const spec of VENDORED_PARSERS) {
    if (!engineBundled) { packages.push({ name: spec.name, vendored: false, reason: 'src/core/parse-index.js is not part of this bundle' }); continue; }
    const found = [path.join(sourceReal, 'node_modules', spec.name), path.join(sourceReal, 'website', 'node_modules', spec.name)]
      .find((dir) => fs.existsSync(path.join(dir, 'package.json')));
    if (!found) {
      if (spec.required) throw taggedError(`Required parser package "${spec.name}" is not installed in ${sourceReal} (run npm ci)`, { exitCode: 2 });
      packages.push({ name: spec.name, vendored: false, reason: 'not installed in the source tree (optional peer dependency)' });
      continue;
    }
    const pkgReal = fs.realpathSync(found);
    const meta = JSON.parse(readFileNoFollow(path.join(pkgReal, 'package.json'), pkgReal).buf.toString('utf8'));
    const files = spec.files.map((f) => `node_modules/${spec.name}/${f}`);
    spec.files.forEach((f, i) => entries.set(files[i], { abs: path.join(pkgReal, ...f.split('/')), root: pkgReal }));
    packages.push({ name: spec.name, version: String(meta.version || ''), license: String(meta.license || ''), vendored: true, files });
  }
  packages.push({ name: 'typescript', vendored: false, reason: 'optional peer dependency, deliberately not bundled (.ts/.tsx files report NOT CHECKED)' });
  return { entries, packages };
}

function collectRuleStandingLedger(sourceReal, standingBundled) {
  if (!standingBundled) return [];
  const abs = path.join(sourceReal, ...RULE_STANDING_LEDGER.split('/'));
  let read;
  try { read = readFileNoFollow(abs, sourceReal); } catch (err) {
    if (err && err.code === 'ENOENT') throw taggedError(`Required rule-standing ledger "${RULE_STANDING_LEDGER}" is missing in ${sourceReal}`, { exitCode: 2 });
    throw err;
  }
  let ledger;
  try { ledger = JSON.parse(read.buf.toString('utf8')); } catch (err) {
    throw taggedError(`Invalid JSON in ${RULE_STANDING_LEDGER}: ${err.message}`, { exitCode: 1 });
  }
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.rules)) {
    throw taggedError(`Invalid rule-standing ledger "${RULE_STANDING_LEDGER}": expected JSON object with rules[]`, { exitCode: 1 });
  }
  return [RULE_STANDING_LEDGER];
}

function collectCoreLibDeps(sourceReal, relSet) {
  const out = [];
  for (const dep of CORE_LIB_DEPS) {
    if (!relSet.has(dep.when)) continue;
    const abs = path.join(sourceReal, ...dep.file.split('/'));
    try { readFileNoFollow(abs, sourceReal); } catch (err) {
      if (err && err.code === 'ENOENT') throw taggedError(`Required core helper "${dep.file}" (needed by ${dep.when}) is missing in ${sourceReal}`, { exitCode: 2 });
      throw err;
    }
    out.push(dep.file);
  }
  return out;
}

function prepareOutputDir(rawOutDir) {
  const outAbs = path.resolve(rawOutDir);
  try {
    const pre = fs.lstatSync(outAbs);
    if (pre.isSymbolicLink()) throw taggedError(`Output directory cannot be a symlink: ${outAbs}`, { exitCode: 1 });
    if (!pre.isDirectory()) throw taggedError(`Output path is not a directory: ${outAbs}`, { exitCode: 1 });
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(outAbs, { recursive: true });
  const post = fs.lstatSync(outAbs);
  if (post.isSymbolicLink()) throw taggedError(`Output directory cannot be a symlink: ${outAbs}`, { exitCode: 1 });
  if (!post.isDirectory()) throw taggedError(`Output path is not a directory: ${outAbs}`, { exitCode: 1 });
  return fs.realpathSync(outAbs);
}

export function packageSovereignAppliance(options = {}) {
  if (!options.outDir || typeof options.outDir !== 'string') throw taggedError('--out-dir <dir> is required', { exitCode: 2 });
  const sourceAbs = path.resolve(options.sourceDir || REPO_ROOT);
  let srcStat;
  try { srcStat = fs.lstatSync(sourceAbs); } catch (err) { throw taggedError(`Source directory not found: ${sourceAbs} (${err.code || err.message})`, { exitCode: 2 }); }
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) throw taggedError(`Source path is not a regular directory: ${sourceAbs}`, { exitCode: 2 });
  const sourceReal = fs.realpathSync(sourceAbs);

  const relSet = new Set([
    ...STATIC_FILES,
    ...collectOfflineClis(sourceReal),
    ...collectOptionalFiles(sourceReal, OPTIONAL_STATIC_FILES),
    ...collectTreeFiles(sourceReal, 'src/core', CODE_EXTS, true),
    ...collectCommercialPacks(sourceReal),
    ...collectTreeFiles(sourceReal, 'integrations/ci', null, false),
  ]);
  for (const rel of collectRuleStandingLedger(sourceReal, relSet.has('src/core/rule-standing.js'))) relSet.add(rel);
  for (const rel of collectCoreLibDeps(sourceReal, relSet)) relSet.add(rel);
  const vendored = collectVendoredParsers(sourceReal, relSet.has('src/core/parse-index.js'));
  for (const rel of vendored.entries.keys()) relSet.add(rel);
  const outReal = prepareOutputDir(options.outDir);

  const files = [];
  let byteSum = 0;
  let pkgVersion = '0.0.0';
  for (const rel of [...relSet].sort(cmpCodepoints)) {
    const origin = vendored.entries.get(rel);
    const { buf, mode } = origin ? readFileNoFollow(origin.abs, origin.root) : readFileNoFollow(path.join(sourceReal, ...rel.split('/')), sourceReal);
    const destFull = path.join(outReal, ...rel.split('/'));
    fs.mkdirSync(path.dirname(destFull), { recursive: true });
    if (!isContained(outReal, fs.realpathSync(path.dirname(destFull)))) throw taggedError(`Destination escapes output dir: ${rel}`, { exitCode: 1 });
    writeFileNoFollow(destFull, buf, (mode & 0o111) ? 0o755 : 0o644);
    if (rel === 'package.json') pkgVersion = String(JSON.parse(buf.toString('utf8')).version || '0.0.0');
    byteSum += buf.length;
    files.push({ path: rel, sha256: sha256Hex(buf), bytes: buf.length });
  }

  const sumsBuf = Buffer.from(`${files.map((f) => `${f.sha256}  ${f.path}`).join('\n')}\n`, 'utf8');
  const sumsPath = path.join(outReal, 'SHA256SUMS');
  writeFileNoFollow(sumsPath, sumsBuf, 0o644);
  const sha256sumsDigest = sha256Hex(sumsBuf);
  const applianceCapabilities = summarizeApplianceCapabilities(files);
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    version: pkgVersion,
    fileCount: files.length,
    totalBytes: byteSum,
    sha256sumsDigest,
    applianceCapabilities,
    vendoredPackages: vendored.packages,
    files,
  };
  const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const manifestPath = path.join(outReal, 'release-manifest.json');
  writeFileNoFollow(manifestPath, manifestBuf, 0o644);
  const manifestSha256 = sha256Hex(manifestBuf);

  const privPem = options.privateKeyPem || (options.keyPath ? readFileNoFollow(path.resolve(options.keyPath), null).buf.toString('utf8') : null);
  let signed = false;
  let keyId = null;
  let dssePath = null;
  if (privPem) {
    const sigOut = signManifestEnvelope(manifest, manifestSha256, sha256sumsDigest, privPem);
    dssePath = path.join(outReal, 'release-manifest.dsse.json');
    writeFileNoFollow(dssePath, `${JSON.stringify(sigOut.envelope, null, 2)}\n`, 0o644);
    signed = true;
    keyId = sigOut.keyId;
  }
  return {
    ok: true, status: 'PASSED', exitCode: 0, outDir: outReal, version: pkgVersion, fileCount: files.length,
    totalBytes: byteSum, sha256sumsDigest, manifestSha256, signed, keyId, manifestPath, sumsPath, dssePath, applianceCapabilities,
    vendoredPackages: vendored.packages,
  };
}

export function verifySovereignApplianceBundle(options = {}) {
  const notChecked = (reason) => ({ ok: false, status: 'NOT CHECKED', exitCode: 2, reason });
  const blocked = (reason) => ({ ok: false, status: 'BLOCKED', exitCode: 1, reason });
  if (!options.bundleDir || typeof options.bundleDir !== 'string') return notChecked('Bundle directory is required');
  const requireSig = options.requireSignature === true;
  if (requireSig && !options.pubkeyPath && !options.publicKeyPem) return notChecked('--require-signature requires --pubkey <ed25519-pub.pem>');

  let pubPem = options.publicKeyPem || null;
  if (!pubPem && options.pubkeyPath) {
    const pubAbs = path.resolve(options.pubkeyPath);
    let pubStat;
    try { pubStat = fs.lstatSync(pubAbs); } catch (err) { return notChecked(`Public key file not accessible: ${pubAbs} (${err.code || err.message})`); }
    if (pubStat.isSymbolicLink() || !pubStat.isFile()) return blocked(`Public key path is not a regular file: ${pubAbs}`);
    pubPem = readFileNoFollow(pubAbs, null).buf.toString('utf8');
  }

  const resolvedDir = path.resolve(options.bundleDir);
  let dirStat;
  try { dirStat = fs.lstatSync(resolvedDir); } catch (err) { return notChecked(`Bundle directory not found: ${resolvedDir} (${err.code || err.message})`); }
  if (dirStat.isSymbolicLink()) return blocked(`Bundle directory cannot be a symlink: ${resolvedDir}`);
  if (!dirStat.isDirectory()) return notChecked(`Bundle path is not a directory: ${resolvedDir}`);
  const bundleRoot = fs.realpathSync(resolvedDir);

  let sumsBuf;
  let manifestBuf;
  try { sumsBuf = readFileNoFollow(path.join(bundleRoot, 'SHA256SUMS'), bundleRoot).buf; } catch (err) { return blocked(`Invalid or missing SHA256SUMS: ${err.message}`); }
  try { manifestBuf = readFileNoFollow(path.join(bundleRoot, 'release-manifest.json'), bundleRoot).buf; } catch (err) { return blocked(`Invalid or missing release-manifest.json: ${err.message}`); }

  const actualSumsDigest = sha256Hex(sumsBuf);
  const actualManifestSha256 = sha256Hex(manifestBuf);
  const sumLines = sumsBuf.toString('utf8').split(/\r?\n/).filter(Boolean);
  if (!sumLines.length) return blocked('SHA256SUMS is empty');
  const sumsMap = new Map();
  for (const line of sumLines) {
    const m = SUM_LINE_RE.exec(line);
    if (!m || !isSafeRelPosix(m[2]) || sumsMap.has(m[2])) return blocked(`Invalid or duplicate SHA256SUMS line: ${line}`);
    sumsMap.set(m[2], m[1]);
  }

  let manifest;
  try { manifest = JSON.parse(manifestBuf.toString('utf8')); } catch (err) { return blocked(`Invalid JSON in release-manifest.json: ${err.message}`); }
  if (!manifest || typeof manifest !== 'object' || manifest.schemaVersion !== SCHEMA_VERSION || typeof manifest.version !== 'string'
    || !Array.isArray(manifest.files) || manifest.fileCount !== manifest.files.length
    || manifest.files.length !== sumsMap.size || !safeHexEqual(manifest.sha256sumsDigest, actualSumsDigest)) {
    return blocked('release-manifest.json schema, fileCount, or sha256sumsDigest mismatch');
  }

  let verifiedBytes = 0;
  for (const entry of manifest.files) {
    if (!entry || !isSafeRelPosix(entry.path) || !safeHexEqual(sumsMap.get(entry.path), entry.sha256)) return blocked(`Manifest entry mismatch: ${entry && entry.path}`);
    let fileRead;
    try { fileRead = readFileNoFollow(path.join(bundleRoot, ...entry.path.split('/')), bundleRoot); } catch (err) { return blocked(`Bundled file check failed for ${entry.path}: ${err.message}`); }
    if (fileRead.buf.length !== entry.bytes) return blocked(`Byte length mismatch for ${entry.path}`);
    const actualHash = sha256Hex(fileRead.buf);
    if (!safeHexEqual(actualHash, entry.sha256)) return blocked(`SHA-256 mismatch for ${entry.path}: expected ${entry.sha256}, got ${actualHash}`);
    verifiedBytes += fileRead.buf.length;
  }
  if (verifiedBytes !== manifest.totalBytes) return blocked(`Byte sum mismatch: expected ${manifest.totalBytes}, got ${verifiedBytes}`);

  const walkBundle = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) return blocked(`Symlink not permitted in bundle: ${toPosix(bundleRoot, full)}`);
      if (ent.isDirectory()) {
        const subReal = fs.realpathSync(full);
        if (!isContained(bundleRoot, subReal)) return blocked(`Directory escapes bundle root: ${full}`);
        const subErr = walkBundle(subReal);
        if (subErr) return subErr;
      } else if (ent.isFile()) {
        const rel = toPosix(bundleRoot, full);
        if (!CONTROL_FILES.has(rel) && !sumsMap.has(rel)) return blocked(`Unexpected extra file in bundle: ${rel}`);
      } else return blocked(`Unsupported entry in bundle: ${toPosix(bundleRoot, full)}`);
    }
    return null;
  };
  const walkErr = walkBundle(bundleRoot);
  if (walkErr) return walkErr;

  const computedCapabilities = summarizeApplianceCapabilities(manifest.files);
  if (manifest.applianceCapabilities !== undefined) {
    if (!manifest.applianceCapabilities || typeof manifest.applianceCapabilities !== 'object' || Array.isArray(manifest.applianceCapabilities)
      || !safeHexEqual(capabilitiesDigest(manifest.applianceCapabilities), capabilitiesDigest(computedCapabilities))) {
      return blocked('release-manifest.json applianceCapabilities mismatch with bundled files');
    }
  }

  let signature = { checked: false, verified: false, status: 'NOT CHECKED', keyId: null, predicateType: null };
  if (pubPem || requireSig) {
    let envelope;
    try { envelope = JSON.parse(readFileNoFollow(path.join(bundleRoot, 'release-manifest.dsse.json'), bundleRoot).buf.toString('utf8')); } catch (err) { return blocked(`Missing or malformed release-manifest.dsse.json: ${err.message}`); }
    const sigRes = verifyManifestEnvelope(envelope, pubPem, {
      manifestSha256: actualManifestSha256,
      sha256sumsDigest: actualSumsDigest,
      fileCount: manifest.fileCount,
      version: manifest.version,
      applianceCapabilities: computedCapabilities,
    });
    if (!sigRes.ok) return blocked(sigRes.reason);
    signature = { checked: true, verified: true, status: 'PASSED', keyId: sigRes.keyId, predicateType: sigRes.predicateType };
  }
  return {
    ok: true, status: 'PASSED', exitCode: 0, bundleDir: bundleRoot, version: manifest.version, fileCount: manifest.fileCount,
    totalBytes: verifiedBytes, sha256sumsDigest: actualSumsDigest, manifestSha256: actualManifestSha256, signature,
    applianceCapabilities: computedCapabilities,
  };
}

export function inspectSovereignApplianceBundle(options = {}) {
  const verified = verifySovereignApplianceBundle(options);
  if (!verified.ok) return verified;
  const caps = verified.applianceCapabilities;
  const bundleRoot = verified.bundleDir;
  for (const binRel of caps.includedBinaries) {
    let binRead;
    try { binRead = readFileNoFollow(path.join(bundleRoot, ...binRel.split('/')), bundleRoot); } catch (err) {
      return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled binary unreadable: ${binRel} (${err.message})` };
    }
    if ((binRead.mode & 0o111) === 0) {
      return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled binary missing executable permission: ${binRel}` };
    }
  }
  for (const packId of caps.includedPacks) {
    for (const reqFile of [`packs/${packId}/pack.json`, `packs/${packId}/index.js`]) {
      let packRead;
      try { packRead = readFileNoFollow(path.join(bundleRoot, ...reqFile.split('/')), bundleRoot); } catch (err) {
        return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled pack incomplete (${reqFile}): ${err.message}` };
      }
      if (reqFile.endsWith('/pack.json')) {
        let meta;
        try { meta = JSON.parse(packRead.buf.toString('utf8')); } catch (err) { return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled pack manifest invalid (${reqFile}): ${err.message}` }; }
        if (!meta || typeof meta !== 'object' || meta.id !== packId) return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled pack manifest id mismatch (${reqFile})` };
      }
    }
  }
  let ruleStandingVerified = false;
  let hasRuleStanding = false;
  try { readFileNoFollow(path.join(bundleRoot, 'src', 'core', 'rule-standing.js'), bundleRoot); hasRuleStanding = true; } catch (err) {
    if (!err || err.code !== 'ENOENT') return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled rule-standing module unreadable: ${err.message}` };
  }
  if (hasRuleStanding) {
    let ledgerRead;
    try { ledgerRead = readFileNoFollow(path.join(bundleRoot, ...RULE_STANDING_LEDGER.split('/')), bundleRoot); } catch (err) {
      return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled rule-standing ledger missing or unreadable (${RULE_STANDING_LEDGER}): ${err.message}` };
    }
    let ledger;
    try { ledger = JSON.parse(ledgerRead.buf.toString('utf8')); } catch (err) {
      return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled rule-standing ledger invalid JSON (${RULE_STANDING_LEDGER}): ${err.message}` };
    }
    if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.rules)) {
      return { ok: false, status: 'BLOCKED', exitCode: 1, reason: `Bundled rule-standing ledger missing rules[] (${RULE_STANDING_LEDGER})` };
    }
    ruleStandingVerified = true;
  }
  return { ...verified, smokeChecks: { executablesVerified: true, packsVerified: true, ruleStandingVerified, verifiedBinaryCount: caps.includedBinaries.length, verifiedCliCount: caps.cliCount, verifiedPackCount: caps.packCount } };
}

function parseCliArgs(argv) {
  const opts = { outDir: null, sourceDir: null, keyPath: null, verifyDir: null, inspectDir: null, pubkeyPath: null, requireSignature: false, json: false, help: false };
  const valMap = { '--out': 'outDir', '--out-dir': 'outDir', '--source-dir': 'sourceDir', '--key': 'keyPath', '--verify': 'verifyDir', '--inspect': 'inspectDir', '--pubkey': 'pubkeyPath' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--require-signature') opts.requireSignature = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (Object.prototype.hasOwnProperty.call(valMap, arg)) {
      if (i + 1 >= argv.length) return { error: `${arg} requires a value` };
      opts[valMap[arg]] = argv[++i];
    } else return { error: `Unknown argument: ${arg}` };
  }
  return opts;
}

function formatTextResult(res) {
  if (!res.ok) return `${res.status}: ${res.reason}`;
  const caps = res.applianceCapabilities || {};
  const sigText = res.signature ? `DSSE ${res.signature.status}${res.signature.keyId ? ` (${res.signature.keyId.slice(0, 12)})` : ''}` : (res.signed ? `DSSE signed (${String(res.keyId || '').slice(0, 12)})` : 'unsigned');
  return `${res.status}: ${res.fileCount} files, ${caps.cliCount || 0} CLIs, ${caps.packCount || 0} packs, ${res.totalBytes} bytes, ${sigText} (${res.sha256sumsDigest.slice(0, 16)}...)`;
}

const emitResult = (res, asJson) => (res.ok ? process.stdout : process.stderr).write(`${asJson ? JSON.stringify(res, null, 2) : formatTextResult(res)}\n`);

function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) { process.stdout.write('Usage:\n  package-sovereign-appliance.mjs (--out <dir> | --out-dir <dir>) [--source-dir <repo>] [--key <ed25519-priv.pem>] [--json]\n  package-sovereign-appliance.mjs --verify <bundle-dir> [--pubkey <ed25519-pub.pem>] [--require-signature] [--json]\n  package-sovereign-appliance.mjs --inspect <bundle-dir> [--pubkey <ed25519-pub.pem>] [--require-signature] [--json]\n'); return 0; }
  const modeCount = [opts.outDir, opts.verifyDir, opts.inspectDir].filter(Boolean).length;
  if (opts.error || modeCount !== 1) { emitResult({ ok: false, status: 'NOT CHECKED', exitCode: 2, reason: opts.error || 'Specify exactly one of --out-dir <dir>, --verify <bundle-dir>, or --inspect <bundle-dir>' }, Boolean(opts.json)); return 2; }
  if (opts.inspectDir) { const res = inspectSovereignApplianceBundle({ bundleDir: opts.inspectDir, pubkeyPath: opts.pubkeyPath, requireSignature: opts.requireSignature }); emitResult(res, opts.json); return res.exitCode; }
  if (opts.verifyDir) { const res = verifySovereignApplianceBundle({ bundleDir: opts.verifyDir, pubkeyPath: opts.pubkeyPath, requireSignature: opts.requireSignature }); emitResult(res, opts.json); return res.exitCode; }
  try { emitResult(packageSovereignAppliance({ outDir: opts.outDir, sourceDir: opts.sourceDir || REPO_ROOT, keyPath: opts.keyPath }), opts.json); return 0; } catch (err) {
    const exitCode = err && err.exitCode ? err.exitCode : (err && (err.code === 'ELOOP' || err.code === 'EESCAPE') ? 1 : 2);
    emitResult({ ok: false, status: exitCode === 1 ? 'BLOCKED' : 'NOT CHECKED', exitCode, reason: err && err.message ? err.message : String(err) }, opts.json);
    return exitCode;
  }
}

function isDirectEntry(argv1, metaUrl) {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  if (path.resolve(argv1) === selfPath) return true;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(selfPath);
  } catch { // error-ok: argv1 may not resolve to an existing file on disk
    return false;
  }
}

if (isDirectEntry(process.argv[1], import.meta.url)) process.exitCode = runCli(process.argv.slice(2));
