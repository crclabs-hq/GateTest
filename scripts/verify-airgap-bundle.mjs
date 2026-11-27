#!/usr/bin/env node
/**
 * GateTest Sovereign Air-Gap Release Bundle Offline Verifier.
 * Fail-closed offline check of SHA256SUMS (realpath-contained, no symlinks or
 * extra files), `.vsix` OPC entries, CycloneDX 1.6 BOM, and Ed25519 DSSE v1
 * release attestation binding the manifest and BOM digests.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readZipEntryNames } = require('../src/core/vsix-packager');
const { verifyMergeAttestation } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');

const UNMANIFESTED_ROOT = new Set(['SHA256SUMS', 'release-attestation.dsse.json', 'release-signing.pub.pem']);
const REQUIRED_VSIX = Object.freeze(['[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json']);
const SUM_LINE_RE = /^([0-9a-f]{64})  (.+)$/;
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function fail(reason) {
  process.stderr.write(`${JSON.stringify({ ok: false, reason })}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { dir: null, pubkey: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if ((arg === '--dir' || arg === '--pubkey') && i + 1 < argv.length) {
      opts[arg === '--dir' ? 'dir' : 'pubkey'] = argv[++i];
    } else {
      fail(`Invalid or incomplete argument: ${arg}`);
    }
  }
  if (!opts.dir) fail('--dir <bundle-dir> is required');
  return opts;
}

function verifyManifest(bundleRoot) {
  const sumsPath = path.join(bundleRoot, 'SHA256SUMS');
  if (!fs.existsSync(sumsPath) || !fs.lstatSync(sumsPath).isFile()) fail('Missing SHA256SUMS manifest');
  const rawSums = fs.readFileSync(sumsPath);
  const sha256SumsDigest = sha256Hex(rawSums);
  const lines = rawSums.toString('utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) fail('SHA256SUMS manifest is empty');

  const manifestMap = new Map();
  for (const line of lines) {
    const m = SUM_LINE_RE.exec(line);
    if (!m) fail(`Malformed SHA256SUMS entry: ${line}`);
    const [, expectedHash, rel] = m;
    if (!rel || rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')
      || rel.split('/').some((s) => !s || s === '.' || s === '..') || UNMANIFESTED_ROOT.has(rel)) {
      fail(`Invalid or disallowed manifest path: ${rel}`);
    }
    if (manifestMap.has(rel)) fail(`Duplicate entry in SHA256SUMS: ${rel}`);

    const full = path.resolve(bundleRoot, rel);
    if (!fs.existsSync(full)) fail(`Manifested file missing: ${rel}`);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) fail(`Manifested path is not a regular file: ${rel}`);
    const real = fs.realpathSync(full);
    if (!real.startsWith(bundleRoot + path.sep)) fail(`Path escapes bundle directory: ${rel}`);

    const actualHash = sha256Hex(fs.readFileSync(real));
    if (actualHash !== expectedHash) fail(`SHA-256 mismatch for ${rel}: expected ${expectedHash}, got ${actualHash}`);
    manifestMap.set(rel, actualHash);
  }

  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) fail(`Symlink not permitted in bundle: ${full}`);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const rel = path.relative(bundleRoot, full).split(path.sep).join('/');
        if (!UNMANIFESTED_ROOT.has(rel) && !manifestMap.has(rel)) fail(`Unexpected unmanifested file: ${rel}`);
      }
    }
  };
  walk(bundleRoot);
  return { manifestMap, sha256SumsDigest };
}

function verifyVsix(bundleRoot, manifestMap) {
  const vsixFiles = [...manifestMap.keys()].filter((r) => r.startsWith('ide/') && r.endsWith('.vsix'));
  if (vsixFiles.length !== 1) fail(`Expected 1 manifested ide/*.vsix package, found ${vsixFiles.length}`);
  const vsixRel = vsixFiles[0];
  const buf = fs.readFileSync(path.join(bundleRoot, vsixRel));
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    fail(`${vsixRel} missing valid ZIP PK signature`);
  }
  let entryNames;
  try { entryNames = readZipEntryNames(buf); } catch (err) { fail(`${vsixRel} ZIP parse failed: ${err.message}`); }
  const set = new Set(entryNames);
  for (const req of REQUIRED_VSIX) {
    if (!set.has(req)) fail(`${vsixRel} missing required OPC entry: ${req}`);
  }
  return { vsixRel, entryCount: entryNames.length };
}

function verifyBom(bundleRoot, manifestMap) {
  const bomRel = 'compliance/sbom-aibom.cdx.json';
  if (!manifestMap.has(bomRel)) fail(`Missing manifested BOM: ${bomRel}`);
  let bom;
  try { bom = JSON.parse(fs.readFileSync(path.join(bundleRoot, bomRel), 'utf8')); } catch (err) {
    fail(`${bomRel} invalid JSON: ${err.message}`);
  }
  if (!bom || typeof bom !== 'object' || Array.isArray(bom)
    || bom.bomFormat !== 'CycloneDX' || bom.specVersion !== '1.6'
    || typeof bom.serialNumber !== 'string' || !/^urn:uuid:[0-9a-f-]{36}$/i.test(bom.serialNumber)
    || typeof bom.version !== 'number' || bom.version < 1
    || !bom.metadata || typeof bom.metadata !== 'object' || !Array.isArray(bom.components)
    || 'summary' in bom || 'notChecked' in bom || 'aibomSummary' in bom) {
    fail(`${bomRel} failed strict CycloneDX 1.6 schema checks`);
  }
  return { bom, bomFileSha256: manifestMap.get(bomRel) };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const resolvedDir = path.resolve(opts.dir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    fail(`Bundle directory does not exist: ${resolvedDir}`);
  }
  const bundleRoot = fs.realpathSync(resolvedDir);
  const { manifestMap, sha256SumsDigest } = verifyManifest(bundleRoot);
  const { vsixRel, entryCount } = verifyVsix(bundleRoot, manifestMap);
  const { bom, bomFileSha256 } = verifyBom(bundleRoot, manifestMap);

  const attPath = path.join(bundleRoot, 'release-attestation.dsse.json');
  if (!fs.existsSync(attPath) || !fs.lstatSync(attPath).isFile()) fail('Missing release-attestation.dsse.json');
  const pubPath = opts.pubkey ? path.resolve(opts.pubkey) : path.join(bundleRoot, 'release-signing.pub.pem');
  if (!fs.existsSync(pubPath) || !fs.lstatSync(pubPath).isFile()) fail(`Trusted public key missing: ${pubPath}`);

  let envelope;
  try { envelope = JSON.parse(fs.readFileSync(attPath, 'utf8')); } catch (err) {
    fail(`Invalid release-attestation.dsse.json: ${err.message}`);
  }
  const ver = verifyMergeAttestation(envelope, fs.readFileSync(pubPath, 'utf8'), {
    commitSha: sha256SumsDigest,
    requireVerdict: 'PASSED',
  });
  if (!ver.ok) fail(`Attestation verification failed: ${ver.reason}`);

  const stmt = ver.statement;
  const d0 = stmt.subject[0] && stmt.subject[0].digest;
  if (!d0 || (d0.gitCommit !== sha256SumsDigest && d0.sha256 !== sha256SumsDigest)) {
    fail('Attestation subject digest does not match verified SHA256SUMS');
  }
  const bomDigests = stmt.predicate && stmt.predicate.bomDigests;
  const canonicalBomHash = sha256Hex(Buffer.from(canonicalJson(bom), 'utf8'));
  if (!bomDigests || bomDigests.sbomSha256 !== canonicalBomHash) {
    fail('Attestation bomDigests.sbomSha256 does not match verified CycloneDX BOM');
  }
  if (bomDigests.combinedBomFileSha256 && bomDigests.combinedBomFileSha256 !== bomFileSha256) {
    fail('Attestation combinedBomFileSha256 does not match verified BOM file hash');
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    dir: bundleRoot,
    verifiedFiles: manifestMap.size,
    sha256SumsDigest,
    vsix: { path: vsixRel, entryCount },
    bom: { bomFormat: bom.bomFormat, specVersion: bom.specVersion, components: bom.components.length },
    attestation: { keyId: ver.keyId, verdict: ver.verdict, predicateType: stmt.predicateType },
  }, null, 2)}\n`);
}

main();
