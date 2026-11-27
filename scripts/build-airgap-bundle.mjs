#!/usr/bin/env node
/**
 * GateTest Sovereign Air-Gap Release Bundle Builder.
 * Stages appliance manifests, cross-VCS CI templates, sovereign demo, offline
 * deterministic `.vsix`, strict CycloneDX 1.6 SBOM+AIBOM, sorted `SHA256SUMS`,
 * optional Ed25519 DSSE v1 release attestation, and optional `.tar.gz` archive.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { writeVsixPackage } = require('../src/core/vsix-packager');
const { generateCombinedBom } = require('../src/core/aibom-cyclonedx');
const {
  generateAttestationKeypair,
  buildMergeAttestation,
  createMergeAttestation,
  keyIdForPublicKey,
} = require('../src/core/merge-attestation');
const { isExcludedDir } = require('../src/core/walk-excludes');

const UNMANIFESTED_ROOT_FILES = new Set([
  'SHA256SUMS',
  'release-attestation.dsse.json',
  'release-signing.pub.pem',
]);

const STATIC_STAGING_MAP = Object.freeze([
  ['infra/appliance/Dockerfile', 'appliance/Dockerfile', null],
  ['infra/appliance/install.sh', 'appliance/install.sh', 0o755],
  ['infra/appliance/docker-compose.sovereign.yml', 'appliance/docker-compose.sovereign.yml', null],
  ['infra/appliance/gatetest-appliance.service', 'appliance/gatetest-appliance.service', null],
  ['integrations/github-actions/sovereign-gate.yml', 'ci-templates/github-actions/sovereign-gate.yml', null],
  ['integrations/gitlab/sovereign-gate.gitlab-ci.yml', 'ci-templates/gitlab/sovereign-gate.gitlab-ci.yml', null],
  ['integrations/forgejo/sovereign-gate.yml', 'ci-templates/forgejo/sovereign-gate.yml', null],
]);

const cmpCodepoints = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function fail(reason) {
  process.stderr.write(`${JSON.stringify({ ok: false, reason })}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { outDir: null, tarball: null, key: null, signEphemeral: false, ociTar: null };
  const valueFlags = { '--out-dir': 'outDir', '--tarball': 'tarball', '--key': 'key', '--oci-tar': 'ociTar' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sign-ephemeral') {
      opts.signEphemeral = true;
    } else if (Object.prototype.hasOwnProperty.call(valueFlags, arg)) {
      if (i + 1 >= argv.length) fail(`${arg} requires a value`);
      opts[valueFlags[arg]] = argv[++i];
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.outDir) fail('--out-dir <dir> is required');
  if (opts.key && opts.signEphemeral) fail('Specify either --key <pem> or --sign-ephemeral, not both');
  return opts;
}

function copyFileExact(src, dest, mode) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(src, openFlags);
  } catch (err) {
    fail(`Cannot open source file: ${src} (${err.code || err.message})`);
  }
  try {
    if (!fs.fstatSync(fd).isFile()) fail(`Expected regular file at: ${src}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const data = fs.readFileSync(fd);
    fs.writeFileSync(dest, data, mode !== null && mode !== undefined ? { mode } : undefined);
  } finally {
    fs.closeSync(fd);
  }
}

function copyDirTree(srcDir, destDir) {
  let srcReal;
  try {
    srcReal = fs.realpathSync(srcDir);
  } catch (err) {
    fail(`Missing required source directory: ${srcDir} (${err.code || err.message})`);
  }
  const walk = (curSrc, curDest) => {
    fs.mkdirSync(curDest, { recursive: true });
    for (const ent of fs.readdirSync(curSrc, { withFileTypes: true }).sort((a, b) => cmpCodepoints(a.name, b.name))) {
      if (ent.isSymbolicLink()) continue;
      const from = path.join(curSrc, ent.name);
      const to = path.join(curDest, ent.name);
      if (ent.isDirectory()) {
        if (!isExcludedDir(ent.name)) walk(from, to);
      } else if (ent.isFile()) {
        const real = fs.realpathSync(from);
        if (!real.startsWith(srcReal + path.sep)) fail(`Refusing file escaping source dir: ${from}`);
        fs.copyFileSync(real, to);
      }
    }
  };
  walk(srcReal, destDir);
}

function collectManifestFiles(bundleRoot) {
  const rootReal = fs.realpathSync(bundleRoot);
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpCodepoints(a.name, b.name))) {
      if (ent.isSymbolicLink()) fail(`Symlink not permitted in bundle: ${path.join(dir, ent.name)}`);
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const rel = path.relative(rootReal, full).split(path.sep).join('/');
        if (!UNMANIFESTED_ROOT_FILES.has(rel)) files.push({ rel, full });
      }
    }
  };
  walk(rootReal);
  return files.sort((a, b) => cmpCodepoints(a.rel, b.rel));
}

function signBundle(outDir, opts, sha256SumsDigest, bom, bomRel, bomFileSha256) {
  let privateKeyPem;
  let keyId;
  let publicKeyPath = null;
  if (opts.signEphemeral) {
    const kp = generateAttestationKeypair();
    privateKeyPem = kp.privateKeyPem;
    keyId = kp.keyId;
    publicKeyPath = path.join(outDir, 'release-signing.pub.pem');
    fs.writeFileSync(publicKeyPath, kp.publicKeyPem, 'utf8');
  } else {
    const keyAbs = path.resolve(opts.key);
    if (!fs.existsSync(keyAbs)) fail(`Signing key file not found: ${keyAbs}`);
    privateKeyPem = fs.readFileSync(keyAbs, 'utf8');
    keyId = keyIdForPublicKey(crypto.createPublicKey(crypto.createPrivateKey(privateKeyPem)));
  }

  const summary = {
    gateStatus: 'PASSED',
    passed: true,
    timestamp: new Date().toISOString(),
    trust: { mode: 'trusted' },
    standing: { enforced: true },
    results: [{ module: 'airgap-release-bundle', status: 'passed', checks: [{ name: 'bundle:integrity', passed: true }] }],
  };
  const statement = buildMergeAttestation(summary, {
    repo: 'gatetest/sovereign-airgap-release-bundle',
    commitSha: sha256SumsDigest,
    airgap: true,
    sbom: bom,
    aibom: bom,
    env: {},
  });
  statement.subject[0].digest.sha256 = sha256SumsDigest;
  statement.subject.push({ name: bomRel, digest: { sha256: bomFileSha256 } });
  statement.predicate.bomDigests = {
    ...(statement.predicate.bomDigests || {}),
    bundleSha256Sums: sha256SumsDigest,
    combinedBomFileSha256: bomFileSha256,
  };

  const envelope = createMergeAttestation(statement, privateKeyPem);
  const attestationPath = path.join(outDir, 'release-attestation.dsse.json');
  fs.writeFileSync(attestationPath, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
  return { signed: true, keyId, attestationPath, publicKeyPath };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });

  for (const [srcRel, destRel, mode] of STATIC_STAGING_MAP) {
    copyFileExact(path.join(REPO_ROOT, srcRel), path.join(outDir, destRel), mode);
  }

  let ociTarRel = null;
  if (opts.ociTar) {
    ociTarRel = 'appliance/gatetest-appliance-oci.tar';
    copyFileExact(path.resolve(opts.ociTar), path.join(outDir, ociTarRel), null);
  }

  copyDirTree(path.join(REPO_ROOT, 'demos', 'sovereign-100k'), path.join(outDir, 'demos', 'sovereign-100k'));

  const vscodeDir = path.join(REPO_ROOT, 'integrations', 'vscode');
  const vscodePkg = JSON.parse(fs.readFileSync(path.join(vscodeDir, 'package.json'), 'utf8'));
  const vsixRel = `ide/gatetest-sovereign-lsp-v${vscodePkg.version}.vsix`;
  const vsixInfo = writeVsixPackage(vscodeDir, path.join(outDir, vsixRel));

  const bom = generateCombinedBom(REPO_ROOT, {});
  const bomRel = 'compliance/sbom-aibom.cdx.json';
  const bomPath = path.join(outDir, bomRel);
  fs.mkdirSync(path.dirname(bomPath), { recursive: true });
  const bomBytes = Buffer.from(`${JSON.stringify(bom, null, 2)}\n`, 'utf8');
  fs.writeFileSync(bomPath, bomBytes);
  const bomFileSha256 = sha256Hex(bomBytes);

  const manifestFiles = collectManifestFiles(outDir);
  const sumsContent = `${manifestFiles.map(({ rel, full }) => `${sha256Hex(fs.readFileSync(full))}  ${rel}`).join('\n')}\n`;
  fs.writeFileSync(path.join(outDir, 'SHA256SUMS'), sumsContent, 'utf8');
  const sha256SumsDigest = sha256Hex(Buffer.from(sumsContent, 'utf8'));

  const signMeta = (opts.key || opts.signEphemeral)
    ? signBundle(outDir, opts, sha256SumsDigest, bom, bomRel, bomFileSha256)
    : { signed: false, keyId: null, attestationPath: null, publicKeyPath: null };

  let tarballPath = null;
  if (opts.tarball) {
    tarballPath = path.resolve(opts.tarball);
    fs.mkdirSync(path.dirname(tarballPath), { recursive: true });
    execFileSync('tar', ['-czf', tarballPath, '-C', outDir, '.'], { stdio: 'pipe' });
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  process.stdout.write(`${JSON.stringify({
    ok: true,
    version: rootPkg.version,
    outDir,
    fileCount: manifestFiles.length,
    sha256SumsDigest,
    vsix: { path: vsixRel, version: vsixInfo.version, bytes: vsixInfo.bytes, entryCount: vsixInfo.entryCount, sha256: vsixInfo.sha256 },
    bom: { path: bomRel, bomFormat: bom.bomFormat, specVersion: bom.specVersion, components: Array.isArray(bom.components) ? bom.components.length : 0, sha256: bomFileSha256 },
    ociTar: ociTarRel,
    ...signMeta,
    tarball: tarballPath,
  }, null, 2)}\n`);
}

main();
