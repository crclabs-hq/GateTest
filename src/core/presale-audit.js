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

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { packageDataRoom, verifyDataRoom } = require('./dataroom-packager');

const BURNDOWN_FILE = 'presale-burndown.json';
const BURNDOWN_SCHEMA = 1;

const asCount = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

/** Severity counts from a report: explicit summary counts, else a tally of findings[].severity. */
function severityCountsFromReport(report) {
  if (!report || typeof report !== 'object') return { critical: null, high: null };
  const s = report.summary || report.counts;
  if (s && asCount(s.critical) !== null && asCount(s.high) !== null) return { critical: s.critical, high: s.high };
  if (!Array.isArray(report.findings)) return { critical: null, high: null };
  const tally = { critical: 0, high: 0 };
  for (const f of report.findings) {
    const sev = String((f && f.severity) || '').toLowerCase();
    if (sev === 'critical' || sev === 'high') tally[sev] += 1;
  }
  return tally;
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
  const cleared = last.critical === 0 && last.high === 0;
  return { status: 'CHECKED', rescans, checkedCount: checked.length, trend, cleared };
}

const write = (dir, name, body) => fs.writeFileSync(path.join(dir, name), `${JSON.stringify(body, null, 2)}\n`);

/**
 * Stage report + SBOM + burn-down, bundle them with the data-room packager, then verify the bundle offline.
 * @returns {{ ok: boolean, verdict: string, reason?: string, package?: object, verification?: object, burndown: object }}
 */
function buildPresaleExport({ report, sbom, history, outDir, privateKeyPem, publicKeyPem, client, generatedAt } = {}) {
  const burndown = computeBurndown(history);
  const refuse = (reason) => ({ ok: false, verdict: 'NOT CHECKED', reason, burndown });
  if (!report || typeof report !== 'object') return refuse('latest report is required');
  if (!sbom || typeof sbom !== 'object') return refuse('SBOM is required');
  if (!privateKeyPem || !publicKeyPem) return refuse('signing key pair is required for a signed export');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-presale-'));
  try {
    write(stage, 'report.json', report);
    write(stage, 'license-sbom.cdx.json', sbom);
    write(stage, BURNDOWN_FILE, { schemaVersion: BURNDOWN_SCHEMA, ...burndown });
    const pkg = packageDataRoom(stage, outDir, {
      privateKeyPem, publicKeyPem, generatedAt,
      title: 'GateTest Pre-Sale Self-Audit Data Room', client: client || 'Self-audit',
    });
    if (!pkg.outDir) return refuse(pkg.reason || 'data-room packaging refused');
    const verification = verifyDataRoom(pkg.outDir, { publicKeyPem });
    // `ok` is bundle integrity: every digest matches and the Ed25519 signature verifies. `verdict` is the
    // evidence verdict the packager derived (NOT CHECKED until attestation artifacts are supplied), never upgraded here.
    const intact = verification.tamperedFiles.length === 0 && verification.missingFiles.length === 0
      && verification.extraFiles.length === 0 && Boolean(verification.signature && verification.signature.verified);
    return { ok: intact, verdict: pkg.verdict, package: pkg, verification, burndown };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = { BURNDOWN_FILE, computeBurndown, severityCountsFromReport, buildPresaleExport };
