'use strict';

/**
 * Deterministic CycloneDX 1.6 SBOM/AIBOM & VEX Release Diff Engine.
 *
 * Compares baseline and release CycloneDX 1.6 bundles offline to classify
 * component deltas, detect newly introduced strong-copyleft or unknown
 * licenses, track new vs. resolved VEX advisories, compute a deterministic
 * SHA-256 diff digest, render an auditor Markdown summary, and optionally sign
 * an Ed25519 DSSE v1 + in-toto Statement v1 envelope.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { classifySpdxLicense } = require('./license-graph');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const SBOM_VEX_DIFF_PREDICATE_TYPE = 'https://gatetest.io/attestations/sbom-vex-diff/v1';
const STRONG_COPYLEFT_IDS = Object.freeze([
  'AGPL-3.0-only', 'AGPL-3.0-or-later', 'GPL-2.0-only', 'GPL-2.0-or-later',
  'GPL-3.0-only', 'GPL-3.0-or-later', 'SSPL-1.0', 'EUPL-1.2',
]);
const STRONG_COPYLEFT_LOWER = new Set(STRONG_COPYLEFT_IDS.map((id) => id.toLowerCase()));
const ACTIVE_VEX_STATES = new Set(['affected', 'exploitable', 'in_triage']);
const INACTIVE_VEX_STATES = new Set(['resolved', 'resolved_with_pedigree', 'not_affected', 'false_positive']);
const MAX_BOM_BYTES = 32 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function safeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function normalizePurlKey(purl) {
  if (typeof purl !== 'string' || !purl.trim()) return '';
  const cleaned = purl.trim().split('#')[0].split('?')[0];
  const lastSlash = cleaned.lastIndexOf('/');
  const atIdx = cleaned.indexOf('@', lastSlash + 1);
  return (atIdx > lastSlash ? cleaned.slice(0, atIdx) : cleaned).toLowerCase();
}

function componentKeyOf(comp) {
  if (typeof comp.purl === 'string' && comp.purl.trim()) return normalizePurlKey(comp.purl);
  const group = typeof comp.group === 'string' ? comp.group.trim() : '';
  const name = typeof comp.name === 'string' ? comp.name.trim() : '';
  if (group && name) return `${group}/${name}`.toLowerCase();
  if (name) return name.toLowerCase();
  const ref = typeof comp['bom-ref'] === 'string' ? comp['bom-ref'].trim() : '';
  return ref ? normalizePurlKey(ref) : '';
}

function compareVersions(a, b) {
  const va = String(a || '').trim().replace(/^v/i, '');
  const vb = String(b || '').trim().replace(/^v/i, '');
  if (va === vb) return 0;
  const [coreA, preA = ''] = va.split('+')[0].split('-', 2);
  const [coreB, preB = ''] = vb.split('+')[0].split('-', 2);
  const pa = coreA.split('.'); const pb = coreB.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const sa = pa[i] === undefined ? '0' : pa[i];
    const sb = pb[i] === undefined ? '0' : pb[i];
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) { if (na !== nb) return na > nb ? 1 : -1; }
    else if (sa !== sb) return sa > sb ? 1 : -1;
  }
  if (!preA && preB) return 1;
  if (preA && !preB) return -1;
  return preA !== preB ? (preA > preB ? 1 : -1) : (va > vb ? 1 : -1);
}

function extractLicenses(comp) {
  const rawList = [];
  for (const entry of Array.isArray(comp.licenses) ? comp.licenses : []) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.expression === 'string' && entry.expression.trim()) rawList.push(entry.expression.trim());
    else if (isPlainObject(entry.license)) {
      const idOrName = (typeof entry.license.id === 'string' && entry.license.id.trim())
        || (typeof entry.license.name === 'string' && entry.license.name.trim());
      if (idOrName) rawList.push(idOrName);
    }
  }
  const unique = [...new Set(rawList)].sort();
  if (unique.length === 0) return { ids: [], hasStrongCopyleft: false, hasUnknown: true, copyleftIds: [] };
  const copyleftIds = [];
  let hasUnknown = false;
  for (const raw of unique) {
    if (STRONG_COPYLEFT_LOWER.has(raw.toLowerCase())) { copyleftIds.push(raw); continue; }
    const cls = classifySpdxLicense(raw);
    if (cls.category === 'strong-copyleft') copyleftIds.push(cls.normalized || raw);
    else if (cls.category === 'missing-or-unknown') hasUnknown = true;
  }
  return { ids: unique, hasStrongCopyleft: copyleftIds.length > 0, hasUnknown, copyleftIds: [...new Set(copyleftIds)].sort() };
}

function indexComponents(doc) {
  const byKey = new Map();
  const refToKey = new Map();
  for (const comp of doc.components) {
    if (!isPlainObject(comp)) continue;
    const key = componentKeyOf(comp);
    if (!key) continue;
    const bomRef = typeof comp['bom-ref'] === 'string' ? comp['bom-ref'].trim() : '';
    const purl = typeof comp.purl === 'string' ? comp.purl.trim() : '';
    if (bomRef) refToKey.set(bomRef, key);
    if (purl) refToKey.set(purl, key);
    const lic = extractLicenses(comp);
    const entry = {
      key, name: String(comp.name || key), group: typeof comp.group === 'string' ? comp.group : '',
      version: String(comp.version || ''), purl, bomRef, licenses: lic.ids,
      hasStrongCopyleft: lic.hasStrongCopyleft, hasUnknown: lic.hasUnknown, copyleftIds: lic.copyleftIds,
    };
    const prev = byKey.get(key);
    if (!prev || compareVersions(entry.version, prev.version) >= 0) byKey.set(key, entry);
  }
  return { byKey, refToKey };
}

function indexVulnerabilities(doc, refToKey) {
  const map = new Map();
  for (const v of Array.isArray(doc.vulnerabilities) ? doc.vulnerabilities : []) {
    if (!isPlainObject(v) || typeof v.id !== 'string' || !v.id.trim()) continue;
    const id = v.id.trim();
    const state = (isPlainObject(v.analysis) && typeof v.analysis.state === 'string' && v.analysis.state.trim().toLowerCase()) || 'affected';
    const active = ACTIVE_VEX_STATES.has(state) || !INACTIVE_VEX_STATES.has(state);
    const severity = (Array.isArray(v.ratings) && isPlainObject(v.ratings[0]) && typeof v.ratings[0].severity === 'string')
      ? v.ratings[0].severity.toLowerCase() : 'unknown';
    const affects = Array.isArray(v.affects) && v.affects.length > 0 ? v.affects : [{ ref: '*' }];
    for (const aff of affects) {
      const rawRef = isPlainObject(aff) && typeof aff.ref === 'string' && aff.ref.trim() ? aff.ref.trim() : '*';
      const target = rawRef === '*' ? '*' : (refToKey.get(rawRef) || normalizePurlKey(rawRef) || rawRef.toLowerCase());
      const k = `${id}::${target}`;
      const existing = map.get(k);
      if (!existing || (active && !existing.active)) map.set(k, { id, target, state, active, severity });
    }
  }
  return map;
}

function validateBundle(doc, label) {
  if (!isPlainObject(doc)) return `${label} bundle must be a JSON object`;
  if (doc.bomFormat !== undefined && doc.bomFormat !== 'CycloneDX') return `${label} bundle bomFormat "${doc.bomFormat}" is not CycloneDX`;
  if (!Array.isArray(doc.components)) return `${label} bundle is missing a valid components array`;
  if (doc.vulnerabilities !== undefined && doc.vulnerabilities !== null && !Array.isArray(doc.vulnerabilities)) {
    return `${label} bundle vulnerabilities field must be an array when present`;
  }
  return null;
}

function buildMarkdownSummary(r) {
  const lines = [
    '# SBOM & VEX Release Diff Report', '',
    `- **Verdict:** \`${r.verdict}\` (exit code \`${r.exitCode}\`)`,
    `- **Diff SHA-256:** \`${r.diffDigestSha256 || 'n/a'}\``,
    `- **Components:** +${r.added.length} added, -${r.removed.length} removed, ^${r.upgraded.length} upgraded, v${r.downgraded.length} downgraded, =${r.unchanged.length} unchanged`,
    `- **License Regressions:** ${r.newCopyleftRisks.length} new strong-copyleft, ${r.newUnknownLicenses.length} new unknown`,
    `- **VEX Advisories:** ${r.newActiveVulnerabilities.length} new active, ${r.resolvedVulnerabilities.length} resolved`,
  ];
  if (r.notChecked.length > 0) lines.push('', '## Not Checked', ...r.notChecked.map((nc) => `- ${nc.file || 'input'}: ${nc.reason}`));
  if (r.newCopyleftRisks.length > 0) lines.push('', '## New Strong-Copyleft Risks', ...r.newCopyleftRisks.map((c) => `- \`${c.name}@${c.version}\` (${c.licenses.join(', ')})`));
  if (r.newActiveVulnerabilities.length > 0) lines.push('', '## New Active VEX Advisories', ...r.newActiveVulnerabilities.map((v) => `- \`${v.id}\` on \`${v.target}\` (${v.state}, severity=${v.severity})`));
  if (r.resolvedVulnerabilities.length > 0) lines.push('', '## Resolved VEX Advisories', ...r.resolvedVulnerabilities.map((v) => `- \`${v.id}\` on \`${v.target}\` (${v.previousState} -> ${v.currentState})`));
  return `${lines.join('\n')}\n`;
}

function signSbomVexDiff(diffResult, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const predicate = {
    verdict: diffResult.verdict, exitCode: diffResult.exitCode, diffDigestSha256: diffResult.diffDigestSha256,
    policy: diffResult.policy, counts: diffResult.counts,
    newCopyleftRisks: diffResult.newCopyleftRisks, newUnknownLicenses: diffResult.newUnknownLicenses,
    newActiveVulnerabilities: diffResult.newActiveVulnerabilities, resolvedVulnerabilities: diffResult.resolvedVulnerabilities,
  };
  if (opts.timestamp) predicate.timestamp = String(opts.timestamp);
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: String(opts.subject || 'sbom-vex-diff'), digest: { sha256: diffResult.diffDigestSha256 } }],
    predicateType: SBOM_VEX_DIFF_PREDICATE_TYPE,
    predicate,
  };
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function verifySbomVexDiffEnvelope(envelope, publicKeyPem) {
  const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
  if (!isPlainObject(envelope)) return fail('Attestation is not a valid DSSE envelope object');
  if (!publicKeyPem) return fail('No trusted Ed25519 public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${envelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('DSSE envelope missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Trusted key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid Ed25519 public key: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => isPlainObject(s) && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No signature matches trusted keyid "${expectedKeyId}"`);
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const verified = matching.some((e) => { const b = decodeStrictBase64(e.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); });
  if (!verified) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  if (!isPlainObject(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== SBOM_VEX_DIFF_PREDICATE_TYPE) return fail(`Unexpected predicateType "${statement.predicateType}"`);
  const sub = Array.isArray(statement.subject) && statement.subject[0];
  const pred = statement.predicate;
  if (!isPlainObject(sub) || !isPlainObject(sub.digest) || !isPlainObject(pred) || !safeHexEqual(sub.digest.sha256, pred.diffDigestSha256)) {
    return fail('Subject digest does not match predicate diffDigestSha256');
  }
  return { ok: true, status: 'verified', keyId: expectedKeyId, verdict: pred.verdict, statement };
}

function makeNotChecked(notChecked, blockCopyleft) {
  const res = {
    verdict: 'NOT CHECKED', exitCode: 2, policy: { blockCopyleft },
    added: [], removed: [], upgraded: [], downgraded: [], unchanged: [],
    newCopyleftRisks: [], newUnknownLicenses: [], newActiveVulnerabilities: [], resolvedVulnerabilities: [],
    counts: { added: 0, removed: 0, upgraded: 0, downgraded: 0, unchanged: 0, newCopyleftRisks: 0, newUnknownLicenses: 0, newActiveVulnerabilities: 0, resolvedVulnerabilities: 0 },
    diffDigestSha256: null, notChecked, dsse: null,
  };
  res.markdownSummary = buildMarkdownSummary(res);
  return res;
}

function diffCycloneDxBundles(baseDoc, headDoc, opts = {}) {
  const blockCopyleft = opts.blockCopyleft !== false;
  const notChecked = [];
  const baseErr = validateBundle(baseDoc, 'base');
  const headErr = validateBundle(headDoc, 'head');
  if (baseErr) notChecked.push({ file: 'base', reason: baseErr });
  if (headErr) notChecked.push({ file: 'head', reason: headErr });
  if (notChecked.length > 0) return makeNotChecked(notChecked, blockCopyleft);

  const baseIdx = indexComponents(baseDoc);
  const headIdx = indexComponents(headDoc);
  const added = []; const removed = []; const upgraded = []; const downgraded = []; const unchanged = [];
  const newCopyleftRisks = []; const newUnknownLicenses = [];
  for (const key of [...new Set([...baseIdx.byKey.keys(), ...headIdx.byKey.keys()])].sort()) {
    const b = baseIdx.byKey.get(key); const h = headIdx.byKey.get(key);
    if (!b && h) added.push({ key, name: h.name, version: h.version, purl: h.purl, licenses: h.licenses });
    else if (b && !h) removed.push({ key, name: b.name, version: b.version, purl: b.purl, licenses: b.licenses });
    else if (b && h) {
      const cmp = compareVersions(h.version, b.version);
      if (cmp === 0) unchanged.push({ key, name: h.name, version: h.version, purl: h.purl, licenses: h.licenses });
      else (cmp > 0 ? upgraded : downgraded).push({ key, name: h.name, fromVersion: b.version, toVersion: h.version, purl: h.purl, licenses: h.licenses });
    }
    if (h && h.hasStrongCopyleft && (!b || !b.hasStrongCopyleft)) {
      newCopyleftRisks.push({ key, name: h.name, version: h.version, licenses: h.copyleftIds, reason: b ? 'relicensed-to-strong-copyleft' : 'newly-added-strong-copyleft' });
    }
    if (h && h.hasUnknown && (!b || !b.hasUnknown)) {
      newUnknownLicenses.push({ key, name: h.name, version: h.version, licenses: h.licenses, reason: b ? 'license-became-unknown' : 'newly-added-unknown-license' });
    }
  }

  const baseVulns = indexVulnerabilities(baseDoc, baseIdx.refToKey);
  const headVulns = indexVulnerabilities(headDoc, headIdx.refToKey);
  const newActiveVulnerabilities = []; const resolvedVulnerabilities = [];
  for (const vk of [...new Set([...baseVulns.keys(), ...headVulns.keys()])].sort()) {
    const bv = baseVulns.get(vk); const hv = headVulns.get(vk);
    if (hv && hv.active && (!bv || !bv.active)) newActiveVulnerabilities.push({ id: hv.id, target: hv.target, state: hv.state, severity: hv.severity });
    else if (bv && bv.active && (!hv || !hv.active)) resolvedVulnerabilities.push({ id: bv.id, target: bv.target, previousState: bv.state, currentState: hv ? hv.state : 'removed', severity: bv.severity });
  }

  const blocked = newActiveVulnerabilities.length > 0 || (blockCopyleft && newCopyleftRisks.length > 0);
  const advisory = !blocked && (newUnknownLicenses.length > 0 || downgraded.length > 0);
  const verdict = blocked ? 'BLOCKED' : (advisory ? 'ADVISORY' : 'PASSED');
  const exitCode = blocked ? 1 : 0;
  const counts = {
    added: added.length, removed: removed.length, upgraded: upgraded.length, downgraded: downgraded.length,
    unchanged: unchanged.length, newCopyleftRisks: newCopyleftRisks.length, newUnknownLicenses: newUnknownLicenses.length,
    newActiveVulnerabilities: newActiveVulnerabilities.length, resolvedVulnerabilities: resolvedVulnerabilities.length,
  };
  const diffDigestSha256 = sha256(canonicalJson({
    schemaVersion: 1, verdict, policy: { blockCopyleft }, added, removed, upgraded, downgraded, unchanged,
    newCopyleftRisks, newUnknownLicenses, newActiveVulnerabilities, resolvedVulnerabilities,
  }));
  const result = {
    verdict, exitCode, policy: { blockCopyleft }, added, removed, upgraded, downgraded, unchanged,
    newCopyleftRisks, newUnknownLicenses, newActiveVulnerabilities, resolvedVulnerabilities,
    counts, diffDigestSha256, notChecked: [], dsse: null,
  };
  result.markdownSummary = buildMarkdownSummary(result);
  if (opts.privateKeyPem) result.dsse = signSbomVexDiff(result, opts.privateKeyPem, opts);
  return result;
}

function readJsonFileNoFollow(filePath, label, maxBytes = MAX_BOM_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim()) return { ok: false, reason: `${label} path is required` };
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-a-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: `exceeds ${maxBytes} byte cap` };
    return { ok: true, data: JSON.parse(fs.readFileSync(fd, 'utf8')) };
  } catch (err) {
    if (err && err.code === 'ELOOP') return { ok: false, reason: 'symlink-refused' };
    return { ok: false, reason: (err && err.code) || (err && err.message) || 'read-error' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

function diffCycloneDxFiles(basePath, headPath, opts = {}) {
  const blockCopyleft = opts.blockCopyleft !== false;
  const notChecked = [];
  const baseRead = readJsonFileNoFollow(basePath, 'base', opts.maxBytes);
  const headRead = readJsonFileNoFollow(headPath, 'head', opts.maxBytes);
  if (!baseRead.ok) notChecked.push({ file: 'base', path: String(basePath || ''), reason: baseRead.reason });
  if (!headRead.ok) notChecked.push({ file: 'head', path: String(headPath || ''), reason: headRead.reason });
  if (notChecked.length > 0) return makeNotChecked(notChecked, blockCopyleft);
  return diffCycloneDxBundles(baseRead.data, headRead.data, { ...opts, subject: opts.subject || `${path.basename(basePath)} -> ${path.basename(headPath)}` });
}

module.exports = {
  SBOM_VEX_DIFF_PREDICATE_TYPE, STRONG_COPYLEFT_IDS,
  diffCycloneDxBundles, diffCycloneDxFiles, signSbomVexDiff, verifySbomVexDiffEnvelope,
};
