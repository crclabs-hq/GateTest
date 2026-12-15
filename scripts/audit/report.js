'use strict';

/**
 * The audit report: one JSON document per run, signed with the existing report
 * signing (HMAC-SHA256 over canonical JSON, src/core/report-provenance.js), and
 * written under /var/lib/gatetest/audit/. Unsigned is said plainly: a report with
 * no key reads `signature.algorithm: "none"` and the reason, never a missing field.
 */

const fs = require('fs');
const path = require('path');
const { signProvenance, signingKeyProblem, MIN_SIGNING_KEY_LENGTH } = require('../../src/core/report-provenance');
const { SEVERITY_RANK } = require('./lib');

const SCHEMA = 'gatetest.audit.v1';
const DEFAULT_DIR = '/var/lib/gatetest/audit';
const KEEP_REPORTS = 700; // 7 days at one run per 15 minutes

function summarize(results) {
  const count = (s) => results.filter((r) => r.state === s).length;
  const sev = results.filter((r) => r.state === 'breach').map((r) => r.severity);
  const worst = sev.length ? sev.reduce((a, b) => (SEVERITY_RANK[b] < SEVERITY_RANK[a] ? b : a)) : null;
  return { ok: count('ok'), breach: count('breach'), not_checked: count('not_checked'), worstSeverity: worst };
}

function signatureFor(body, env) {
  const key = env.GATETEST_REPORT_SIGNING_KEY;
  if (typeof key === 'string' && key.length >= MIN_SIGNING_KEY_LENGTH) return signProvenance(body, key);
  const problem = signingKeyProblem(key);
  return { algorithm: 'none', reason: problem || 'no GATETEST_REPORT_SIGNING_KEY in the auditor environment; this report is UNSIGNED' };
}

/** @param {object[]} results probe results @param {{now: Date, host?: string, db?: object, env?: object}} meta */
function buildReport(results, meta) {
  const body = {
    schema: SCHEMA,
    generatedAt: meta.now.toISOString(),
    host: meta.host || null,
    db: meta.db || { readOnly: 'not_checked' },
    summary: summarize(results),
    probes: results,
  };
  return { ...body, signature: signatureFor(body, meta.env || {}) };
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o640 });
  fs.renameSync(tmp, file);
}

/** Writes `audit-<stamp>.json` and `latest.json`, then prunes the oldest beyond KEEP_REPORTS. */
function writeReport(report, dir = DEFAULT_DIR) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  const stamp = report.generatedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = path.join(dir, `audit-${stamp}.json`);
  writeAtomic(file, text);
  writeAtomic(path.join(dir, 'latest.json'), text);
  const old = fs.readdirSync(dir).filter((f) => /^audit-.*\.json$/.test(f)).sort().slice(0, -KEEP_REPORTS);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  return file;
}

/** The emitter's only memory between runs: when each fingerprint was first seen healthy again. */
function readState(dir = DEFAULT_DIR) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    return s && typeof s.okSince === 'object' && s.okSince ? s : { okSince: {} };
  } catch {
    return { okSince: {} };
  }
}

function writeState(state, dir = DEFAULT_DIR) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  writeAtomic(path.join(dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

/** When the current spell of database-blind runs began (blind.js), or null; a missing or unreadable file is no spell. */
function readBlindSince(dir = DEFAULT_DIR) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'blind.json'), 'utf8'));
    return s && typeof s.since === 'string' ? s.since : null;
  } catch {
    return null;
  }
}

function writeBlindSince(since, dir = DEFAULT_DIR) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
  writeAtomic(path.join(dir, 'blind.json'), `${JSON.stringify({ since }, null, 2)}\n`);
}

module.exports = { readBlindSince, writeBlindSince, SCHEMA, DEFAULT_DIR, KEEP_REPORTS, summarize, buildReport, writeReport, readState, writeState };
