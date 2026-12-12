'use strict';

/**
 * Clean-before-you-sell self-audit mode (GT-C.24) for the M&A packs
 * (tech-dd-license, mergers-dataroom).
 *
 * A founder reruns the pack on their own repository until the deal blockers
 * are gone. This module has two jobs, both built on what already exists:
 *
 *   1. computeBurndown(): the remediation burn-down, critical and high counts
 *      per rescan from stored scan history, oldest first, with the trend.
 *   2. buildPresaleExport(): the data-room export, a signed bundle of the
 *      latest report, the SBOM and the burn-down history. Bundling, signing
 *      and offline verification are src/core/dataroom-packager.js (one
 *      definition, Doctrine #4); this file only stages the three artifacts.
 *
 * Four-state honesty: a rescan whose stored row carries no severity counts
 * is NOT CHECKED, never counted as zero. A burn-down with no checked rescan
 * is NOT CHECKED. An export without a signing key is NOT CHECKED.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { packageDataRoom, verifyDataRoom } = require('./dataroom-packager');
const { keyIdForPublicKey, safeHexEqual } = require('./dsse-envelope');

const BURNDOWN_FILE = 'presale-burndown.json';
const BURNDOWN_SCHEMA = 1;
const PRESALE_SIGNING_KEY_PAIRS = Object.freeze([
  Object.freeze({ privateEnv: 'GATETEST_DATAROOM_SIGNING_KEY', publicEnv: 'GATETEST_DATAROOM_PUBLIC_KEY' }),
  Object.freeze({ privateEnv: 'DATAROOM_SIGNING_KEY', publicEnv: 'DATAROOM_PUBLIC_KEY' }),
  Object.freeze({ privateEnv: 'ATTESTATION_PRIVATE_KEY', publicEnv: 'ATTESTATION_PUBLIC_KEY' }),
  Object.freeze({ privateEnv: 'ATTESTATION_SIGNING_KEY', publicEnv: 'ATTESTATION_PUBLIC_KEY' }),
]);
const PRESALE_SIGNING_KEY_ENVS = Object.freeze(PRESALE_SIGNING_KEY_PAIRS.map((p) => p.privateEnv));
const PRESALE_PUBLIC_KEY_ENVS = Object.freeze([...new Set(PRESALE_SIGNING_KEY_PAIRS.map((p) => p.publicEnv))]);
const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]+-----[\s\S]+-----END [A-Z0-9 ]+-----/;
const KNOWN_FINDING_SEVERITIES = new Set([
  'critical', 'high', 'medium', 'moderate', 'low', 'warning', 'warn', 'info', 'informational', 'note',
]);
const INCOMPLETE_GATE_STATUSES = new Set(['PARTIAL', 'NOT_CHECKED', 'NOT CHECKED', 'INCOMPLETE']);
const COMPLETE_MODULE_STATUSES = new Set(['passed', 'pass', 'failed', 'fail']);

const asCount = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const hasSeverityCounts = (c) => Boolean(c && typeof c === 'object' && asCount(c.critical) !== null && asCount(c.high) !== null);
const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function parseJsonMaybe(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; } // error-ok: unreadable JSON falls closed to NOT CHECKED
}

/** True when any stored module entry did not run cleanly (skipped, crashed, notChecked, or unknown status). */
function hasIncompleteStoredModules(modules) {
  const list = storedModulesOf(modules);
  if (list.length === 0) return false;
  return list.some((m) => {
    if (!m || typeof m !== 'object') return true;
    const s = typeof m.status === 'string' ? m.status.trim().toLowerCase() : '';
    return !COMPLETE_MODULE_STATUSES.has(s) || Boolean(m.crashed || m.skipped || m.notChecked);
  });
}

function isDiffScoped(d) {
  if (!d) return false;
  if (d === true) return true;
  if (typeof d === 'string') return d.trim().toLowerCase() !== 'full';
  if (!isPlainObj(d)) return true;
  if (String(d.scope || '').trim().toLowerCase() === 'diff' || Number(d.filesNotChecked) > 0) return true;
  return String(d.scope || '').trim().toLowerCase() !== 'full' && Object.keys(d).length > 0;
}

/** True when a report/scanResult carries partial, diff-scoped, unparsed, crashed, unread, or non-CLI-fallback honesty signals. */
function hasIncompleteReportSignals(report) {
  if (!isPlainObj(report)) return true;
  if (report.notChecked === true || report.coverageTruncated === true || report.nothingChecked === true
    || report.budgetLimited === true || Boolean(report.interrupted)) return true;
  if (Boolean(report.error) || String(report.status || '').trim().toLowerCase() === 'failed') return true;
  if (typeof report.unparsedFiles === 'number' && report.unparsedFiles > 0) return true;
  if (Array.isArray(report.unparsedFiles) && report.unparsedFiles.length > 0) return true;
  if (report.readCoverage && Number(report.readCoverage.unread) > 0) return true;
  if (isDiffScoped(report.diffScope)) return true;
  if ((report.budget && Number(report.budget.deferredCount) > 0) || Number(report.budgetDeferredCount) > 0) return true;
  if (report.coverage && report.coverage.truncated === true) return true;
  if (report.partial && INCOMPLETE_GATE_STATUSES.has(String(report.partial.status || '').trim().toUpperCase())) return true;
  if (report.changedAllRead === false || (report.changedAllRead === null && report.changedSetUnknown === true)) return true;
  if (report.totalModules === 0) return true;
  const em = isPlainObj(report.engineMeta) ? report.engineMeta : null;
  if (em) {
    if (isDiffScoped(em.diffScope)) return true;
    if (em.workspaceTruncated === true || Boolean(em.resultTruncated) || Boolean(em.interrupted)) return true;
    if (em.coverage && em.coverage.truncated === true) return true;
    if (em.budget && Number(em.budget.deferredCount) > 0) return true;
    if (Array.isArray(em.deferred) && em.deferred.length > 0) return true;
    if (em.crashed && Number(em.crashed.count) > 0) return true;
    if (Boolean(em.error)) return true;
    if (Array.isArray(em.modulesNotChecked) && em.modulesNotChecked.length > 0) return true;
    if (Array.isArray(em.modulesRequested) && em.modulesRequested.length > 0) return true;
  }
  const emGate = String((em && em.gateStatus) || '').trim().toUpperCase();
  const repGate = String(report.gateStatus || '').trim().toUpperCase();
  if (INCOMPLETE_GATE_STATUSES.has(emGate) || INCOMPLETE_GATE_STATUSES.has(repGate)) return true;
  if (typeof report.engine === 'string' && report.engine.trim() !== '' && report.engine !== 'cli') return true;
  if (Array.isArray(report.modules) && (report.modules.length === 0 || hasIncompleteStoredModules(report.modules))) return true;
  return false;
}

/** Severity counts from a report: explicit summary counts, else a tally of findings[].severity. Fails closed on incomplete scans. */
function severityCountsFromReport(report) {
  if (!isPlainObj(report) || hasIncompleteReportSignals(report)) return { critical: null, high: null };
  for (const cand of [report.severity, report.summary, report.counts, report]) {
    if (isPlainObj(cand) && asCount(cand.critical) !== null && asCount(cand.high) !== null) {
      return { critical: cand.critical, high: cand.high };
    }
  }
  if (!Array.isArray(report.findings)) return { critical: null, high: null };
  const totalIssues = asCount(report.totalIssues);
  if (totalIssues !== null && report.findings.length < totalIssues) return { critical: null, high: null };
  if (isPlainObj(report.findingSummary) && asCount(report.findingSummary.total) !== null
    && report.findingSummary.total > report.findings.length) return { critical: null, high: null };
  const tally = { critical: 0, high: 0 };
  for (const f of report.findings) {
    if (!f || typeof f !== 'object') return { critical: null, high: null };
    const sev = typeof f.severity === 'string' ? f.severity.trim().toLowerCase() : '';
    if (!KNOWN_FINDING_SEVERITIES.has(sev)) return { critical: null, high: null };
    if (sev === 'critical' || sev === 'high') tally[sev] += 1;
  }
  return tally;
}

/** Encode per-module summary for scan_history.module_summary JSONB, attaching _severity only when checked & non-empty complete. */
function encodeModuleSummary(modules, severity) {
  const list = Array.isArray(modules) ? modules : [];
  if (!Array.isArray(modules) || list.length === 0 || !hasSeverityCounts(severity) || hasIncompleteStoredModules(list)) return list;
  return { modules: list, _severity: { critical: severity.critical, high: severity.high } };
}

/** Extract the per-module array from either legacy array module_summary or envelope { modules, _severity }. */
function storedModulesOf(moduleSummary) {
  const parsed = parseJsonMaybe(moduleSummary);
  if (Array.isArray(parsed)) return parsed;
  if (isPlainObj(parsed) && Array.isArray(parsed.modules)) return parsed.modules;
  return [];
}

/** Extract checked critical/high counts from scan_history.module_summary._severity; absent/malformed -> nulls. */
function extractSeverityFromModuleSummary(moduleSummary) {
  const parsed = parseJsonMaybe(moduleSummary);
  if (isPlainObj(parsed) && isPlainObj(parsed._severity) && hasSeverityCounts(parsed._severity)) {
    return { critical: parsed._severity.critical, high: parsed._severity.high };
  }
  return { critical: null, high: null };
}

function toIso(v) {
  const t = v instanceof Date ? v : new Date(v);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
}

/**
 * @param {Array<{scannedAt: string|Date, critical?: number, high?: number}>} history rescans in any order
 * @returns {{ status: 'CHECKED'|'NOT CHECKED', rescans: object[], checkedCount: number, trend: string,
 *   cleared: boolean, reason?: string }}
 */
function computeBurndown(history) {
  if (!Array.isArray(history) || history.length === 0) {
    return { status: 'NOT CHECKED', rescans: [], checkedCount: 0, trend: 'not_checked', cleared: false, reason: 'no rescans in scan history' };
  }
  const rows = history
    .map((h) => ({ at: toIso(h && h.scannedAt), critical: asCount(h && h.critical), high: asCount(h && h.high) }))
    .filter((r) => r.at !== null)
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  let prev = null;
  const rescans = rows.map((r, i) => {
    const checked = r.critical !== null && r.high !== null;
    const total = checked ? r.critical + r.high : null;
    const delta = checked && prev !== null ? total - prev : null;
    if (checked) prev = total;
    return { rescan: i + 1, scannedAt: r.at, critical: r.critical, high: r.high, total, delta,
      status: checked ? 'CHECKED' : 'NOT CHECKED' };
  });
  const checked = rescans.filter((r) => r.status === 'CHECKED');
  if (checked.length === 0) {
    return { status: 'NOT CHECKED', rescans, checkedCount: 0, trend: 'not_checked', cleared: false,
      reason: 'stored scan history carries no critical/high counts' };
  }
  const first = checked[0].total;
  const last = checked[checked.length - 1];
  let trend = 'flat';
  if (checked.length < 2) trend = 'baseline';
  else if (last.total < first) trend = 'down';
  else if (last.total > first) trend = 'up';
  const latest = rescans[rescans.length - 1];
  const cleared = latest.status === 'CHECKED' && latest.critical === 0 && latest.high === 0;
  return { status: 'CHECKED', rescans, checkedCount: checked.length, trend, cleared };
}

/** Map raw scan_history rows ({ scanned_at|scannedAt, module_summary }) into a presale burn-down. */
function burndownFromHistoryRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return computeBurndown([]);
  return computeBurndown(rows.map((r) => {
    const ms = r && r.module_summary;
    const mods = storedModulesOf(ms);
    const sev = (mods.length > 0 && !hasIncompleteStoredModules(mods))
      ? extractSeverityFromModuleSummary(ms)
      : { critical: null, high: null };
    return { scannedAt: r && (r.scanned_at ?? r.scannedAt), ...sev };
  }));
}

/** Load tenant-scoped scan_history rows via injected getRepoHistory and compute the presale burn-down. */
async function loadPresaleBurndown({ sql, repoUrl, ownerEmail, limit = 50, getRepoHistory } = {}) {
  if (typeof getRepoHistory !== 'function') {
    return { status: 'NOT CHECKED', rescans: [], checkedCount: 0, trend: 'not_checked', cleared: false, reason: 'scan history loader is required' };
  }
  const maxRows = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50;
  const rows = await getRepoHistory(sql, repoUrl, maxRows, { tenantId: ownerEmail });
  return burndownFromHistoryRows(rows);
}

function normalizePem(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.includes('\\n') && !trimmed.includes('\n') ? trimmed.replace(/\\n/g, '\n') : trimmed;
}

/** Validate an Ed25519 private key PEM (and optional matching public key PEM); fail closed without echoing key material. */
function validateEd25519KeyPair(privateKeyPem, publicKeyPem) {
  const privPem = normalizePem(privateKeyPem);
  if (!privPem || !PEM_BLOCK_RE.test(privPem)) return { ok: false, reason: 'presale signing key is not a valid PEM private key' };
  let privKey;
  try { privKey = crypto.createPrivateKey(privPem); }
  catch { return { ok: false, reason: 'presale signing key could not be parsed as a PEM private key' }; } // error-ok: fail closed without leaking key text
  if (privKey.asymmetricKeyType !== 'ed25519') {
    return { ok: false, reason: `presale signing key must be Ed25519 (got ${privKey.asymmetricKeyType || 'unknown'})` };
  }
  const derivedPubKey = crypto.createPublicKey(privKey);
  const derivedPublicPem = derivedPubKey.export({ type: 'spki', format: 'pem' });
  const keyId = keyIdForPublicKey(derivedPubKey);
  if (publicKeyPem !== undefined && publicKeyPem !== null && String(publicKeyPem).trim() !== '') {
    const pubPem = normalizePem(publicKeyPem);
    if (!PEM_BLOCK_RE.test(pubPem)) return { ok: false, reason: 'presale public key is not a valid PEM public key' };
    let pubKey;
    try { pubKey = crypto.createPublicKey(pubPem); }
    catch { return { ok: false, reason: 'presale public key could not be parsed as a PEM public key' }; } // error-ok: fail closed without leaking key text
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      return { ok: false, reason: `presale public key must be Ed25519 (got ${pubKey.asymmetricKeyType || 'unknown'})` };
    }
    if (!safeHexEqual(keyIdForPublicKey(pubKey), keyId)) {
      return { ok: false, reason: 'presale public key does not match private signing key' };
    }
  }
  return { ok: true, privateKeyPem: privPem, publicKeyPem: derivedPublicPem, keyId };
}

/**
 * Resolve and validate the Ed25519 signing key pair from environment variables.
 * Canonical env var: GATETEST_DATAROOM_SIGNING_KEY (fallbacks: DATAROOM_SIGNING_KEY,
 * ATTESTATION_PRIVATE_KEY, ATTESTATION_SIGNING_KEY). Derives the matching SPKI public key
 * and verifies any explicit public key env var against it. Fail closed on missing/invalid key.
 */
function resolvePresaleSigningKey(env = process.env) {
  const srcEnv = env && typeof env === 'object' ? env : {};
  let matched = null;
  let rawPriv = '';
  for (const pair of PRESALE_SIGNING_KEY_PAIRS) {
    if (typeof srcEnv[pair.privateEnv] === 'string' && srcEnv[pair.privateEnv].trim()) {
      matched = pair;
      rawPriv = srcEnv[pair.privateEnv];
      break;
    }
  }
  if (!matched) {
    return { ok: false, reason: `no Ed25519 presale signing key configured (set ${PRESALE_SIGNING_KEY_PAIRS[0].privateEnv})` };
  }
  const rawPub = typeof srcEnv[matched.publicEnv] === 'string' && srcEnv[matched.publicEnv].trim()
    ? srcEnv[matched.publicEnv]
    : undefined;
  const validated = validateEd25519KeyPair(rawPriv, rawPub);
  return validated.ok ? { ...validated, source: matched.privateEnv } : validated;
}

const write = (dir, name, body) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(body, null, 2)}\n`);

/**
 * Stage report + SBOM + burn-down, bundle them with the data-room packager, then verify the bundle offline.
 * @returns {{ ok: boolean, verdict: string, reason?: string, package?: object, verification?: object, burndown: object }}
 */
function buildPresaleExport({ report, sbom, history, outDir, privateKeyPem, publicKeyPem, env, client, generatedAt } = {}) {
  const burndown = computeBurndown(history);
  const refuse = (reason) => ({ ok: false, verdict: 'NOT CHECKED', reason, burndown });
  if (!report || typeof report !== 'object') return refuse('latest report is required');
  if (!sbom || typeof sbom !== 'object') return refuse('SBOM is required');
  let signingPriv = privateKeyPem;
  let signingPub = publicKeyPem;
  if (!signingPriv && !signingPub && env) {
    const resolved = resolvePresaleSigningKey(env);
    if (!resolved.ok) return refuse(resolved.reason);
    signingPriv = resolved.privateKeyPem;
    signingPub = resolved.publicKeyPem;
  } else {
    if (!signingPriv || !signingPub) return refuse('signing key pair is required for a signed export');
    const validated = validateEd25519KeyPair(signingPriv, signingPub);
    if (!validated.ok) return refuse(validated.reason);
    signingPriv = validated.privateKeyPem;
    signingPub = validated.publicKeyPem;
  }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-presale-'));
  try {
    write(stage, 'report.json', report);
    write(stage, 'license-sbom.cdx.json', sbom);
    write(stage, BURNDOWN_FILE, { schemaVersion: BURNDOWN_SCHEMA, ...burndown });
    const pkg = packageDataRoom(stage, outDir, {
      privateKeyPem: signingPriv, publicKeyPem: signingPub, generatedAt,
      title: 'GateTest Pre-Sale Self-Audit Data Room', client: client || 'Self-audit',
    });
    if (!pkg.outDir) return refuse(pkg.reason || 'data-room packaging refused');
    const verification = verifyDataRoom(pkg.outDir, { publicKeyPem: signingPub });
    // `ok` is bundle integrity: every digest matches and the Ed25519 signature verifies. `verdict` is the
    // evidence verdict the packager derived (NOT CHECKED until attestation artifacts are supplied), never upgraded here.
    const intact = verification.tamperedFiles.length === 0 && verification.missingFiles.length === 0
      && verification.extraFiles.length === 0 && Boolean(verification.signature && verification.signature.verified);
    return { ok: intact, verdict: pkg.verdict, package: pkg, verification, burndown };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = {
  BURNDOWN_FILE,
  PRESALE_SIGNING_KEY_ENVS,
  PRESALE_PUBLIC_KEY_ENVS,
  hasSeverityCounts,
  hasIncompleteStoredModules,
  hasIncompleteReportSignals,
  severityCountsFromReport,
  encodeModuleSummary,
  storedModulesOf,
  extractSeverityFromModuleSummary,
  computeBurndown,
  burndownFromHistoryRows,
  loadPresaleBurndown,
  resolvePresaleSigningKey,
  buildPresaleExport,
};
