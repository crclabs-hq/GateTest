'use strict';

/**
 * Sovereign Audit Console — Offline Compliance & Governance Evidence Loader.
 * Zero-egress, read-only, O_NOFOLLOW + fstatSync + realpathSync contained loader
 * for EU CRA Technical Annex, EU AI Act Conformity Dossier, Fleet Executive
 * Scorecard, and Hash-Chained Attestation Ledger with strict four-state honesty.
 */

const fs = require('node:fs');
const path = require('node:path');
const { verifyCraAnnex } = require('./cra-annex-builder');
const { verifyAiActDossier } = require('./eu-ai-act-conformity');
const { verifyLedger } = require('./attestation-ledger');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_COMPLIANCE_BYTES = 4 * 1024 * 1024;
const VALID_VERDICTS = Object.freeze(new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']));
const COMPLIANCE_FILES = Object.freeze({
  craAnnexDsse: 'cra-annex.dsse.json',
  craAnnex: 'cra-annex.json',
  euAiActDsse: 'eu-ai-act.dsse.json',
  euAiAct: 'eu-ai-act.json',
  executiveScorecard: 'executive-scorecard.json',
  attestationLedgerJsonl: 'attestation-ledger.jsonl',
  attestationLedgerJson: 'attestation-ledger.json',
});

const isContainedPath = (realRoot, realTarget) => {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realTarget === realRoot || realTarget.startsWith(prefix);
};

const normalizeVerdict = (raw) => {
  const norm = String(raw || '').trim().toUpperCase().replace(/_/g, ' ');
  return VALID_VERDICTS.has(norm) ? norm : 'NOT CHECKED';
};

const isDsseEnvelope = (doc) => Boolean(
  doc && typeof doc === 'object' && !Array.isArray(doc) && typeof doc.payloadType === 'string' && Array.isArray(doc.signatures),
);

function deriveFromStatuses(statuses, fallback) {
  if (!Array.isArray(statuses) || statuses.length === 0) return normalizeVerdict(fallback);
  const norm = statuses.map(normalizeVerdict);
  if (norm.includes('BLOCKED')) return 'BLOCKED';
  if (norm.includes('NOT CHECKED')) return 'NOT CHECKED';
  if (norm.includes('ADVISORY')) return 'ADVISORY';
  return 'PASSED';
}

/** Read a regular file strictly contained inside `evidenceDir` via O_NOFOLLOW + fstatSync. */
function readContainedFileNoFollow(evidenceDir, filename) {
  if (typeof filename !== 'string' || !filename || filename.includes('\0') || filename.includes('..')
    || filename.includes('/') || filename.includes('\\') || path.basename(filename) !== filename) {
    return { status: 'refused', file: String(filename || ''), reason: 'path traversal refused', raw: null, realPath: null };
  }
  let realRoot;
  try { realRoot = fs.realpathSync(evidenceDir); } catch (err) {
    return { status: 'missing', file: filename, reason: `evidence directory unavailable: ${err.code || err.message}`, raw: null, realPath: null };
  }
  const candidate = path.resolve(realRoot, filename);
  if (!isContainedPath(realRoot, candidate)) return { status: 'refused', file: filename, reason: 'resolved path escapes evidence directory', raw: null, realPath: null };
  let fd;
  try { fd = fs.openSync(candidate, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', file: filename, reason: `${filename} not present`, raw: null, realPath: null };
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { status: 'refused', file: filename, reason: `symlink refused by O_NOFOLLOW (${filename})`, raw: null, realPath: null };
    return { status: 'invalid', file: filename, reason: `open failed: ${err.code || err.message}`, raw: null, realPath: null };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { status: 'refused', file: filename, reason: 'evidence entry is not a regular file', raw: null, realPath: null };
    if (stat.size > MAX_COMPLIANCE_BYTES) return { status: 'refused', file: filename, reason: `evidence file exceeds 4 MB cap (${stat.size} bytes)`, raw: null, realPath: null };
    const realFile = fs.realpathSync(candidate);
    if (!isContainedPath(realRoot, realFile)) return { status: 'refused', file: filename, reason: 'symlink or resolved path escapes evidence directory', raw: null, realPath: null };
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = fs.readSync(fd, buf, offset, stat.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { status: 'ok', file: filename, reason: null, raw: buf.subarray(0, offset).toString('utf8'), realPath: realFile };
  } finally {
    fs.closeSync(fd);
  }
}

const pickArtifact = (evidenceDir, primaryFile, fallbackFile) => {
  const first = readContainedFileNoFollow(evidenceDir, primaryFile);
  return first.status !== 'missing' || !fallbackFile ? first : readContainedFileNoFollow(evidenceDir, fallbackFile);
};

function loadJsonArtifact(evidenceDir, primaryFile, fallbackFile, refusedFiles) {
  const fileRes = pickArtifact(evidenceDir, primaryFile, fallbackFile);
  if (fileRes.status === 'refused') {
    refusedFiles.push({ file: fileRes.file, reason: fileRes.reason });
    return { state: 'refused', file: fileRes.file, reason: fileRes.reason, data: null };
  }
  if (fileRes.status !== 'ok') return { state: fileRes.status, file: fileRes.status === 'missing' ? null : fileRes.file, reason: fileRes.reason, data: null };
  try {
    const data = JSON.parse(fileRes.raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { state: 'invalid', file: fileRes.file, reason: `${fileRes.file} must contain a JSON object`, data: null };
    return { state: 'ok', file: fileRes.file, reason: null, data };
  } catch (err) {
    return { state: 'invalid', file: fileRes.file, reason: `invalid JSON in ${fileRes.file}: ${err.message}`, data: null };
  }
}

function loadSignedComplianceDoc(evidenceDir, publicKeyPem, refusedFiles, cfg) {
  const base = { status: 'NOT CHECKED', signatureStatus: 'missing', verified: false, file: null, keyId: null, ...cfg.defaults };
  const art = loadJsonArtifact(evidenceDir, cfg.dsseFile, cfg.plainFile, refusedFiles);
  if (art.state === 'refused') return { ...base, status: 'BLOCKED', signatureStatus: 'refused', file: art.file, reason: art.reason };
  if (art.state !== 'ok') return { ...base, signatureStatus: art.state, file: art.file, reason: art.reason };
  const doc = art.data;
  if (isDsseEnvelope(doc)) {
    if (!publicKeyPem) return { ...base, signatureStatus: 'unverified', file: art.file, reason: `Signed DSSE ${cfg.label} present, but publicKeyPem is not configured` };
    const res = cfg.verifyFn(doc, publicKeyPem);
    if (!res.ok) return { ...base, status: 'BLOCKED', signatureStatus: 'tampered', file: art.file, reason: res.reason };
    const payload = cfg.extractPayload(res);
    return { ...base, ...cfg.summarize(payload), status: normalizeVerdict(payload.verdict), signatureStatus: 'verified', verified: true, file: art.file, keyId: res.keyId || null, reason: res.reason };
  }
  const unsigned = cfg.validateUnsigned(doc);
  if (!unsigned.ok) return { ...base, signatureStatus: 'invalid', file: art.file, reason: unsigned.reason };
  return { ...base, ...cfg.summarize(doc), status: unsigned.status, signatureStatus: 'unsigned', file: art.file, reason: `Unsigned ${cfg.label} (no DSSE Ed25519 envelope)` };
}

const CRA_CFG = {
  dsseFile: COMPLIANCE_FILES.craAnnexDsse, plainFile: COMPLIANCE_FILES.craAnnex, label: 'CRA Technical Annex',
  verifyFn: verifyCraAnnex, extractPayload: (r) => r.annex,
  defaults: { regulation: 'Regulation (EU) 2024/2847', product: null, version: null, clauseCount: 0, counts: null, reason: 'cra-annex.dsse.json / cra-annex.json not present' },
  summarize: (a) => ({
    regulation: a.regulation || 'Regulation (EU) 2024/2847', product: (a.product && a.product.name) || null,
    version: (a.product && a.product.version) || null, clauseCount: Array.isArray(a.clauses) ? a.clauses.length : 0, counts: a.counts || null,
  }),
  validateUnsigned: (doc) => (!Array.isArray(doc.clauses) && !VALID_VERDICTS.has(String(doc.verdict || '').toUpperCase())
    ? { ok: false, reason: 'Unrecognized CRA Technical Annex structure' }
    : { ok: true, status: Array.isArray(doc.clauses) ? deriveFromStatuses(doc.clauses.map((c) => c && c.status), doc.verdict) : normalizeVerdict(doc.verdict) }),
};

const EU_AI_ACT_CFG = {
  dsseFile: COMPLIANCE_FILES.euAiActDsse, plainFile: COMPLIANCE_FILES.euAiAct, label: 'EU AI Act conformity dossier',
  verifyFn: verifyAiActDossier, extractPayload: (r) => r.dossier,
  defaults: { regulation: 'Regulation (EU) 2024/1689', riskTier: null, systemName: null, summary: null, reason: 'eu-ai-act.dsse.json / eu-ai-act.json not present' },
  summarize: (d) => ({ regulation: d.regulation || 'Regulation (EU) 2024/1689', riskTier: d.riskTier || null, systemName: d.systemName || null, summary: d.summary || null }),
  validateUnsigned: (doc) => {
    const hasArticles = doc.articles && typeof doc.articles === 'object' && !Array.isArray(doc.articles);
    if (!hasArticles && !VALID_VERDICTS.has(String(doc.verdict || '').toUpperCase())) return { ok: false, reason: 'Unrecognized EU AI Act conformity dossier structure' };
    return { ok: true, status: hasArticles ? deriveFromStatuses(Object.values(doc.articles).map((a) => a && a.status), doc.verdict) : normalizeVerdict(doc.verdict) };
  },
};

function loadExecutiveScorecard(evidenceDir, refusedFiles) {
  const base = {
    status: 'NOT CHECKED', verdict: 'NOT CHECKED', file: null, fleetName: null, grade: null, score: null,
    totalRepos: 0, passedRepos: 0, blockedRepos: 0, advisoryRepos: 0, notCheckedRepos: 0, totalBlocking: 0,
    verifiedAttestationPct: null, reason: 'executive-scorecard.json not present',
  };
  const art = loadJsonArtifact(evidenceDir, COMPLIANCE_FILES.executiveScorecard, null, refusedFiles);
  if (art.state === 'refused') return { ...base, status: 'BLOCKED', verdict: 'BLOCKED', file: art.file, reason: art.reason };
  if (art.state !== 'ok') return { ...base, file: art.file, reason: art.reason };
  const doc = art.data;
  const t = doc.totals && typeof doc.totals === 'object' ? doc.totals : {};
  const totalRepos = Number.isInteger(t.totalRepos) ? t.totalRepos : (Array.isArray(doc.repos) ? doc.repos.length : 0);
  const blockedRepos = Number.isInteger(t.blockedRepos) ? t.blockedRepos : 0;
  const totalBlocking = Number.isInteger(t.totalBlocking) ? t.totalBlocking : 0;
  const notCheckedRepos = Number.isInteger(t.notCheckedRepos) ? t.notCheckedRepos : 0;
  let verdict = normalizeVerdict(doc.fleetVerdict || doc.verdict);
  if (blockedRepos > 0 || totalBlocking > 0) verdict = 'BLOCKED';
  else if (totalRepos === 0 || notCheckedRepos > 0) verdict = 'NOT CHECKED';
  return {
    ...base, status: verdict, verdict, file: art.file, fleetName: doc.fleetName || null, grade: doc.grade || null,
    score: typeof doc.score === 'number' && Number.isFinite(doc.score) ? doc.score : null,
    totalRepos, passedRepos: Number.isInteger(t.passedRepos) ? t.passedRepos : 0, blockedRepos,
    advisoryRepos: Number.isInteger(t.advisoryRepos) ? t.advisoryRepos : 0, notCheckedRepos, totalBlocking,
    verifiedAttestationPct: typeof t.verifiedAttestationPct === 'number' ? t.verifiedAttestationPct : null,
    reason: totalRepos === 0 ? 'Fleet scorecard contains 0 repositories (NOT CHECKED)' : `${totalRepos} repo(s) · ${totalBlocking} blocking`,
  };
}

function loadAttestationLedger(evidenceDir, publicKeyPem, refusedFiles) {
  const base = {
    status: 'NOT CHECKED', integrity: 'missing', verified: false, file: null, entriesVerified: 0, headSeq: -1,
    headHash: null, activeKeys: [], revokedKeys: [], errors: [], reason: 'attestation-ledger.jsonl / attestation-ledger.json not present',
  };
  const fileRes = pickArtifact(evidenceDir, COMPLIANCE_FILES.attestationLedgerJsonl, COMPLIANCE_FILES.attestationLedgerJson);
  if (fileRes.status === 'refused') {
    refusedFiles.push({ file: fileRes.file, reason: fileRes.reason });
    return { ...base, status: 'BLOCKED', integrity: 'refused', file: fileRes.file, errors: [fileRes.reason], reason: fileRes.reason };
  }
  if (fileRes.status !== 'ok') return { ...base, integrity: fileRes.status, file: fileRes.status === 'missing' ? null : fileRes.file, reason: fileRes.reason };
  const lines = fileRes.raw.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return { ...base, integrity: 'invalid', file: fileRes.file, reason: `${fileRes.file} is empty` };
  let res;
  try {
    const opts = publicKeyPem && lines.some((l) => l.includes('"logSignature"')) ? { operatorPublicKeyPem: publicKeyPem } : {};
    res = verifyLedger(fileRes.realPath, opts);
  } catch (err) {
    return { ...base, status: 'BLOCKED', integrity: err && err.code === 'ELOOP' ? 'refused' : 'error', file: fileRes.file, errors: [err.message], reason: err.message };
  }
  if (res.ok) {
    return {
      ...base, status: 'PASSED', integrity: 'verified', verified: true, file: fileRes.file, entriesVerified: res.entriesVerified,
      headSeq: res.headSeq, headHash: res.headHash, activeKeys: res.activeKeys, revokedKeys: res.revokedKeys, errors: [],
      reason: `Hash chain verified (${res.entriesVerified} entries, head seq ${res.headSeq})`,
    };
  }
  const onlyParseErr = res.entriesVerified === 0 && res.headSeq === -1 && res.errors.length > 0
    && res.errors.every((e) => /invalid JSON|must be a JSON object|contains no entries/i.test(e));
  return {
    ...base, status: onlyParseErr ? 'NOT CHECKED' : 'BLOCKED', integrity: onlyParseErr ? 'invalid' : 'tampered',
    verified: false, file: fileRes.file, entriesVerified: res.entriesVerified, headSeq: res.headSeq, headHash: res.headHash,
    activeKeys: res.activeKeys, revokedKeys: res.revokedKeys, errors: res.errors,
    reason: res.errors[0] || 'Attestation ledger hash-chain verification failed',
  };
}

/** Load and offline-verify all compliance & governance artifacts inside `evidenceDir`. */
function loadComplianceEvidence(evidenceDir, publicKeyPem = null) {
  const refusedFiles = [];
  const craAnnex = loadSignedComplianceDoc(evidenceDir, publicKeyPem, refusedFiles, CRA_CFG);
  const euAiAct = loadSignedComplianceDoc(evidenceDir, publicKeyPem, refusedFiles, EU_AI_ACT_CFG);
  const executiveScorecard = loadExecutiveScorecard(evidenceDir, refusedFiles);
  const attestationLedger = loadAttestationLedger(evidenceDir, publicKeyPem, refusedFiles);
  const overallStatus = refusedFiles.length > 0
    ? 'BLOCKED'
    : deriveFromStatuses([craAnnex.status, euAiAct.status, executiveScorecard.status, attestationLedger.status], 'NOT CHECKED');
  return { ok: true, mode: 'sovereign-loopback', evidenceDir: path.resolve(evidenceDir), overallStatus, craAnnex, euAiAct, executiveScorecard, attestationLedger, refusedFiles };
}

/** Render the Compliance & Governance Posture section using only existing console CSS classes. */
function renderComplianceSectionHtml(compliance, escapeHtml) {
  if (!compliance || typeof compliance !== 'object') return '';
  const esc = typeof escapeHtml === 'function' ? escapeHtml : (v) => String(v == null ? '' : v);
  const { craAnnex: cra = {}, euAiAct: ai = {}, executiveScorecard: sc = {}, attestationLedger: led = {} } = compliance;
  const refused = Array.isArray(compliance.refusedFiles) ? compliance.refusedFiles : [];
  const alertHtml = refused.length > 0
    ? `<section class="alert"><strong>Compliance Containment Refusal:</strong> ${refused.map((r) => `${esc(r.file)} (${esc(r.reason)})`).join('; ')}</section>`
    : '';
  const card = (title, val, meta) => `<article class="card"><div class="label">${title}</div><div class="val">${esc(val)}</div><div class="muted">${esc(meta)}</div></article>`;
  const craMeta = [cra.signatureStatus, cra.product ? `${cra.product}${cra.version ? `@${cra.version}` : ''}` : null, cra.reason].filter(Boolean).join(' · ');
  const aiMeta = [ai.signatureStatus, ai.riskTier ? `tier: ${ai.riskTier}` : null, ai.systemName, ai.reason].filter(Boolean).join(' · ');
  const scMeta = [sc.fleetName, sc.totalRepos ? `${sc.totalRepos} repos · ${sc.totalBlocking} blocking` : null, sc.reason].filter(Boolean).join(' · ');
  const ledMeta = [led.integrity, led.entriesVerified ? `${led.entriesVerified} entries` : null, led.headHash ? `head ${String(led.headHash).slice(0, 12)}` : null, led.reason].filter(Boolean).join(' · ');
  return `${alertHtml}<section><div class="label">Compliance &amp; Governance Posture (${esc(compliance.overallStatus || 'NOT CHECKED')})</div><div class="grid">`
    + card('EU CRA Technical Annex', cra.status || 'NOT CHECKED', craMeta)
    + card('EU AI Act Conformity', ai.status || 'NOT CHECKED', aiMeta)
    + card('Fleet Executive Scorecard', sc.grade ? `${sc.status} (${sc.grade})` : (sc.status || 'NOT CHECKED'), scMeta)
    + card('Attestation Ledger', led.status || 'NOT CHECKED', ledMeta)
    + '</div></section>';
}

module.exports = { COMPLIANCE_FILES, loadComplianceEvidence, renderComplianceSectionHtml };
