'use strict';

/**
 * Human-Oversight Transparency Log & Strict CycloneDX 1.6 Extended AIBOM Builder
 * for `src/core/ai-inventory-ast.js`.
 */

const path = require('path');
const crypto = require('crypto');
const { purlFor } = require('./sbom-cyclonedx');
const { verifyMergeAttestation } = require('./merge-attestation');

const PKG_VERSION = require('../../package.json').version;
const prop = (name, value) => ({ name, value: String(value) });

function deterministicUrnUuid(seed) {
  const h = crypto.createHash('sha256').update(seed).digest('hex');
  const v = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0');
  return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

function collectInventoryAssetList(inv = {}) {
  return [
    ...(inv.packages || []).map((p) => ({
      ref: `aibom:pkg:${p.ecosystem}:${p.name}`,
      category: p.category,
      name: p.name,
      path: (p.locations && p.locations[0]) || p.name,
    })),
    ...(inv.modelWeights || []).map((w) => ({
      ref: `aibom:weight:${w.path}`,
      category: 'model-weight',
      name: w.name,
      path: w.path,
    })),
    ...(inv.promptTemplates || []).map((pr) => ({
      ref: `aibom:prompt:${pr.path}`,
      category: 'prompt-template',
      name: pr.name,
      path: pr.path,
    })),
    ...(inv.agentConfigs || []).map((c) => ({
      ref: `aibom:config:${c.path}`,
      category: 'agent-config',
      name: c.name,
      path: c.path,
    })),
  ];
}

/** Cross-reference verified Ed25519 DSSE merge attestations with inventoried AI assets. */
function buildOversightTransparencyLog(inventory, attestations = [], opts = {}) {
  const assets = collectInventoryAssetList(inventory || {});
  const notCheckedItems = (inventory && Array.isArray(inventory.notChecked)) ? inventory.notChecked : [];
  const rawList = Array.isArray(attestations) ? attestations : (attestations ? [attestations] : []);
  const verifiedAttestations = [];
  const rejectedAttestations = [];
  const notCheckedAttestations = [];
  const coveredRefs = new Set();
  let repoWidePassed = false;

  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];
    const id = (item && item.id) || `attestation-${idx + 1}`;
    const envelope = item && item.envelope ? item.envelope : item;
    const pubKey = (item && item.publicKeyPem !== undefined) ? item.publicKeyPem : opts.publicKeyPem;
    const res = verifyMergeAttestation(envelope, pubKey, (item && item.expected) || opts.expected || {});
    if (!res.ok) {
      (res.status === 'not-checked' ? notCheckedAttestations : rejectedAttestations).push({
        id, status: res.status, reason: res.reason,
      });
      continue;
    }
    const bomDigests = res.statement && res.statement.predicate && res.statement.predicate.bomDigests;
    if (opts.aibomSha256 && bomDigests && bomDigests.aibomSha256 && bomDigests.aibomSha256 !== opts.aibomSha256) {
      rejectedAttestations.push({ id, status: 'invalid', reason: 'Attestation AIBOM SHA-256 digest mismatch' });
      continue;
    }
    verifiedAttestations.push({
      id,
      keyId: res.keyId,
      verdict: res.verdict,
      timestamp: (res.statement && res.statement.predicate && res.statement.predicate.timestamp) || null,
      subjects: (res.statement && res.statement.subject) || [],
    });
    if (res.verdict === 'PASSED') {
      if (item && Array.isArray(item.assetRefs) && item.assetRefs.length > 0) {
        item.assetRefs.forEach((r) => coveredRefs.add(String(r)));
      } else {
        repoWidePassed = true;
      }
    }
  }

  const tamperedDetected = rejectedAttestations.length > 0;
  const noVerifiable = rawList.length === 0
    || (verifiedAttestations.length === 0 && !tamperedDetected && notCheckedAttestations.length > 0);
  const assetStatus = assets.map((a) => {
    const covered = !tamperedDetected
      && (repoWidePassed || coveredRefs.has(a.ref) || coveredRefs.has(a.path) || coveredRefs.has(a.name));
    return { ...a, oversight: covered ? 'verified' : (noVerifiable ? 'not-checked' : 'unattested') };
  });
  const oversightVerifiedCount = assetStatus.filter((a) => a.oversight === 'verified').length;
  const unattestedAssetCount = assets.length - oversightVerifiedCount;

  let verdict = 'ADVISORY';
  if (tamperedDetected) verdict = 'ADVISORY';
  else if (assets.length === 0) verdict = notCheckedItems.length > 0 ? 'NOT CHECKED' : 'PASSED';
  else if (noVerifiable) verdict = 'NOT CHECKED';
  else if (unattestedAssetCount === 0 && notCheckedItems.length === 0) verdict = 'PASSED';

  return {
    generatedAt: opts.timestamp || new Date().toISOString(),
    verdict,
    tamperedDetected,
    totalAssets: assets.length,
    oversightVerifiedCount,
    unattestedAssetCount,
    verifiedAttestationCount: verifiedAttestations.length,
    rejectedAttestationCount: rejectedAttestations.length,
    notCheckedAttestationCount: notCheckedAttestations.length,
    verifiedAttestations,
    rejectedAttestations,
    notCheckedAttestations,
    euAiActControls: {
      article12RecordKeeping: {
        status: tamperedDetected ? 'ADVISORY' : (verifiedAttestations.length > 0 ? 'PASSED' : 'NOT CHECKED'),
        detail: tamperedDetected
          ? `${rejectedAttestations.length} attestation(s) rejected during verification`
          : `${verifiedAttestations.length} verified attestation(s) recorded`,
      },
      article13Transparency: {
        status: notCheckedItems.length > 0 ? 'NOT CHECKED' : 'PASSED',
        detail: `${assets.length} AI asset(s) inventoried`,
      },
      article14HumanOversight: {
        status: verdict,
        detail: `${oversightVerifiedCount}/${assets.length} asset(s) backed by verified PASSED attestations`,
      },
      article53TechnicalDocs: {
        status: notCheckedItems.length > 0 ? 'ADVISORY' : 'PASSED',
        detail: 'CycloneDX 1.6 AIBOM inventory prepared',
      },
    },
    assetStatus,
  };
}

function withSha256(comp, sha256) {
  if (typeof sha256 === 'string' && /^[0-9a-f]{64}$/i.test(sha256)) {
    comp.hashes = [{ alg: 'SHA-256', content: sha256.toLowerCase() }];
  }
  return comp;
}

/** Build a strict schema-valid CycloneDX 1.6 AIBOM JSON document from an inventory. */
function buildExtendedAibom(inventory, opts = {}) {
  const inv = inventory || {};
  const log = opts.oversightLog || null;
  const oversightByRef = new Map(((log && log.assetStatus) || []).map((e) => [e.ref, e.oversight]));
  const statusFor = (ref) => oversightByRef.get(ref) || 'not-checked';
  const components = [];

  for (const p of inv.packages || []) {
    const ref = `aibom:pkg:${p.ecosystem}:${p.name}`;
    components.push({
      type: 'library',
      'bom-ref': ref,
      name: p.name,
      version: p.version || 'unspecified',
      purl: purlFor(p.name, p.version === 'unspecified' ? '' : p.version, p.ecosystem),
      properties: [
        prop('gatetest:aibom:category', p.category),
        prop('gatetest:aibom:locations', (p.locations || []).join(', ') || 'unknown'),
        prop('gatetest:aibom:sources', (p.sources || []).join(', ') || 'unknown'),
        prop('gatetest:aibom:oversight', statusFor(ref)),
      ],
    });
  }
  for (const w of inv.modelWeights || []) {
    const ref = `aibom:weight:${w.path}`;
    components.push(withSha256({
      type: 'machine-learning-model',
      'bom-ref': ref,
      name: w.name,
      properties: [
        prop('gatetest:aibom:category', 'model-weight'),
        prop('gatetest:aibom:location', w.path),
        prop('gatetest:aibom:format', String(w.extension || '').replace(/^\./, '') || 'binary'),
        prop('gatetest:aibom:bytes', w.bytes || 0),
        prop('gatetest:aibom:oversight', statusFor(ref)),
      ],
    }, w.sha256));
  }
  for (const pr of inv.promptTemplates || []) {
    const ref = `aibom:prompt:${pr.path}`;
    components.push(withSha256({
      type: 'data',
      'bom-ref': ref,
      name: pr.path,
      properties: [
        prop('gatetest:aibom:category', 'prompt-template'),
        prop('gatetest:aibom:location', pr.path),
        prop('gatetest:aibom:bytes', pr.bytes || 0),
        prop('gatetest:aibom:oversight', statusFor(ref)),
      ],
    }, pr.sha256));
  }
  for (const cfg of inv.agentConfigs || []) {
    const ref = `aibom:config:${cfg.path}`;
    const props = [
      prop('gatetest:aibom:category', 'agent-config'),
      prop('gatetest:aibom:kind', cfg.kind || 'agent-config'),
      prop('gatetest:aibom:location', cfg.path),
      prop('gatetest:aibom:oversight', statusFor(ref)),
    ];
    if (Array.isArray(cfg.servers) && cfg.servers.length > 0) {
      props.push(prop('gatetest:aibom:servers', cfg.servers.join(', ')));
    }
    components.push(withSha256({ type: 'file', 'bom-ref': ref, name: cfg.path, properties: props }, cfg.sha256));
  }

  const notCheckedEntries = (inv.notChecked || []).map((n) => `${n.path}: ${n.reason}`);
  const projectName = opts.projectName || (inv.rootDir ? path.basename(path.resolve(inv.rootDir)) : 'workspace');
  const serialSeed = `extended-aibom:${projectName}:${components.map((c) => c['bom-ref']).join('\n')}`;

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    serialNumber: deterministicUrnUuid(serialSeed),
    version: 1,
    metadata: {
      timestamp: opts.timestamp || new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'gatetest', version: PKG_VERSION }] },
      properties: [
        prop('gatetest:bom-kind', 'extended-aibom'),
        prop('gatetest:aibom:summary:packages', (inv.packages || []).length),
        prop('gatetest:aibom:summary:model-weights', (inv.modelWeights || []).length),
        prop('gatetest:aibom:summary:prompt-templates', (inv.promptTemplates || []).length),
        prop('gatetest:aibom:summary:agent-configs', (inv.agentConfigs || []).length),
        prop('gatetest:aibom:summary:total-components', components.length),
        prop('gatetest:aibom:oversight-verdict', log ? log.verdict : 'NOT CHECKED'),
        prop('gatetest:aibom:oversight-verified', log ? log.oversightVerifiedCount : 0),
        prop('gatetest:aibom:oversight-unattested', log ? log.unattestedAssetCount : components.length),
        prop('gatetest:aibom:not-checked-count', notCheckedEntries.length),
        ...notCheckedEntries.map((v) => prop('gatetest:aibom:not-checked', v)),
      ],
    },
    components,
  };
}

module.exports = { buildOversightTransparencyLog, buildExtendedAibom };
