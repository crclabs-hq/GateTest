'use strict';

/**
 * One-click auditor / board evidence bundle (GT-C.18).
 *
 * Assembles a directory: manifest.json + each artifact + a SHA-256 per artifact
 * + manifest.dsse.json (Ed25519 DSSE v1 over the manifest). Every input that is
 * missing is recorded in the manifest as NOT CHECKED with a reason, never
 * omitted. Reuses the existing generators; no egress, no new dependencies.
 * Verification: src/core/evidence-bundle-verify.js (offline, public key only).
 */

const fs = require('fs');
const path = require('path');
const { canonicalJson, sha256Hex, signDsseStatement } = require('./dsse-envelope');
const { buildCycloneDx } = require('./sbom-cyclonedx');
const { generateAibom } = require('./aibom-cyclonedx');
const { analyzeDirectoryReachability, buildCycloneDxVexBom } = require('./vex-reachability');
const { getComplianceMapping } = require('./compliance-mappings');
const { createMergeAttestation } = require('./merge-attestation');

const BUNDLE_PREDICATE_TYPE = 'https://gatetest.io/attestation/evidence-bundle/v1';
const MANIFEST_FILE = 'manifest.json';
const SIGNATURE_FILE = 'manifest.dsse.json';

const nc = (reason) => ({ status: 'NOT CHECKED', reason });

function coverageOf(report) {
  const results = Array.isArray(report && report.results) ? report.results : [];
  const modules = results.map((m) => {
    const checks = Array.isArray(m && m.checks) ? m.checks : [];
    return { module: String((m && (m.module || m.name)) || 'unknown'), checks: checks.length, failed: checks.filter((c) => c && !c.passed).length };
  });
  return { modulesRun: modules.length, checksRun: modules.reduce((n, m) => n + m.checks, 0), modules };
}

function complianceOf(coverage) {
  const owasp = new Set(); const cis = new Set(); const soc2 = new Set(); const byModule = {};
  for (const m of coverage.modules) {
    if (m.failed === 0) continue;
    const map = getComplianceMapping(m.module);
    byModule[m.module] = map;
    (map.owasp || []).forEach((c) => owasp.add(c));
    (map.cis || []).forEach((c) => cis.add(c));
    (map.soc2 || []).forEach((c) => soc2.add(c));
  }
  const sorted = (s) => [...s].sort();
  return { owasp: sorted(owasp), cis: sorted(cis), soc2: sorted(soc2), byModule };
}

function tryGenerate(label, fn) {
  try { return fn(); } catch (err) { return { error: `${label} failed: ${err.message}` }; }
}

/** Collect {name, content, notChecked}: content is a JS value serialised as JSON. */
function collectArtifacts(report, opts) {
  const root = opts.projectRoot ? path.resolve(opts.projectRoot) : null;
  const out = []; const notChecked = {};
  const add = (name, value) => out.push({ name, value });
  const skip = (key, reason) => { notChecked[key] = nc(reason); };

  add('coverage.json', coverageOf(report));
  const comp = complianceOf(out[0].value);
  add('compliance-map.json', comp);

  if (!root) {
    ['sbom', 'aibom', 'vex'].forEach((k) => skip(k, 'no --project directory supplied'));
  } else {
    const sbom = tryGenerate('sbom', () => buildCycloneDx(root, { timestamp: opts.issuedAt }));
    if (sbom.bom) add('sbom.cdx.json', sbom.bom); else skip('sbom', sbom.error || sbom.reason || 'no supported lockfile found');
    const aibom = tryGenerate('aibom', () => generateAibom(root, {}));
    const aibomDoc = aibom && (aibom.bom || (aibom.bomFormat ? aibom : null));
    if (aibomDoc) add('aibom.cdx.json', aibomDoc); else skip('aibom', (aibom && aibom.error) || 'AIBOM generator returned no document');
    if (!Array.isArray(opts.advisories)) skip('vex', 'no offline advisory input supplied (--advisories)');
    else {
      const vex = tryGenerate('vex', () => analyzeDirectoryReachability(root, opts.advisories, {}));
      if (vex.status === 'checked') add('vex.cdx.json', vex.bom || buildCycloneDxVexBom(vex, {})); else skip('vex', vex.error || 'reachability analysis not checked');
    }
  }
  return { artifacts: out, notChecked };
}

/**
 * @param {object} report scan report / runner summary
 * @param {{outDir:string, privateKeyPem:string, projectRoot?:string, advisories?:object[], issuedAt?:string}} opts
 * @returns {{manifest:object, outDir:string}}
 */
function buildEvidenceBundle(report, opts = {}) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!opts.outDir) throw new TypeError('outDir is required');
  if (!opts.privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const issuedAt = opts.issuedAt || new Date().toISOString();
  const { artifacts, notChecked } = collectArtifacts(report, { ...opts, issuedAt });

  const attestation = createMergeAttestation(report, opts.privateKeyPem, { issuedAt, projectRoot: opts.projectRoot });
  artifacts.push({ name: 'attestation.dsse.json', value: attestation });

  fs.mkdirSync(opts.outDir, { recursive: true });
  const listed = artifacts.map(({ name, value }) => {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    fs.writeFileSync(path.join(opts.outDir, name), text);
    return { name, sha256: sha256Hex(Buffer.from(text, 'utf8')), bytes: Buffer.byteLength(text) };
  });
  const manifest = { schema: BUNDLE_PREDICATE_TYPE, issuedAt, artifacts: listed, notChecked };
  fs.writeFileSync(path.join(opts.outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  const envelope = signDsseStatement(manifest, opts.privateKeyPem, {
    predicateType: BUNDLE_PREDICATE_TYPE,
    subjects: listed.map((a) => ({ name: a.name, digest: { sha256: a.sha256 } })),
  });
  fs.writeFileSync(path.join(opts.outDir, SIGNATURE_FILE), `${JSON.stringify(envelope, null, 2)}\n`);
  return { manifest, outDir: opts.outDir };
}

module.exports = { buildEvidenceBundle, BUNDLE_PREDICATE_TYPE, MANIFEST_FILE, SIGNATURE_FILE, canonicalJson };
