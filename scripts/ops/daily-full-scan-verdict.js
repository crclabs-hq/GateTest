#!/usr/bin/env node
'use strict';

/**
 * The verdict of the daily full-power scan (.gluecron/workflows/daily-full-scan.yml).
 *
 * Reads what the scan step left in one directory and decides RED or GREEN, three
 * states in the Doctrine #1 sense: a scan that did not run, a report that was
 * not signed or does not verify, and files that were not read are RED, never a
 * quiet pass. A blocking finding on main is RED too: main being dirty is a signal.
 *
 *   node scripts/ops/daily-full-scan-verdict.js <dir>
 *
 * <dir> holds: report.json (the scan's stdout), scan.err (its stderr, whose
 * first line says "Scanning N files ... (M in scope)"), scan-exit.txt,
 * verify-exit.txt, files-total.txt (`git ls-files`), sha.txt, and reports/
 * (the signed report the scan wrote).
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  ESTATE_FRESH_HOURS,
  SUBMIT_FAILURE_EXIT_CODE,
  verifyEstateReportSubmission,
  evaluateEstateFreshness,
  formatSubmitFailure,
} = require('../../src/core/estate-daily-intake');

/** Files read below this share of the tracked files is RED (binary and ignored files are not read). */
const MIN_READ_SHARE = 0.95;

function readText(dir, name) {
  try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { return null; }
}
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** The banner's "Scanning 4937 files ... (4937 in scope)" as numbers, or null. */
function parseBanner(err) {
  const m = /Scanning (\d+) files[^\n]*?\((\d+) in scope\)/.exec(err || '');
  return m ? { files: Number(m[1]), inScope: Number(m[2]) } : null;
}

/** Pure: facts in, { red: string[], lines: string[] } out. */
function judge(f) {
  const red = [];
  const rep = f.report;
  if (f.scanExit === null || ![0, 1].includes(f.scanExit)) red.push(`the scan did not complete (exit ${f.scanExit === null ? 'unknown' : f.scanExit}; 124 is the timeout)`);
  if (!rep) red.push('the scan wrote no readable JSON report');
  if (!f.signed) red.push('the signed report is missing');
  else if (!f.signed.signature) red.push('the report on disk is unsigned');
  if (f.verifyExit !== 0) red.push(`verify-report failed (exit ${f.verifyExit === null ? 'not run' : f.verifyExit})`);
  const tracked = Number.parseInt(f.filesTotal, 10) || 0;
  const read = f.banner ? f.banner.files : null;
  if (read === null) red.push('the scan banner (files read) is missing: files read is not checked');
  else if (tracked > 0 && read < Math.ceil(tracked * MIN_READ_SHARE)) red.push(`files read ${read} of ${tracked} tracked is under ${MIN_READ_SHARE * 100}%`);
  if (f.banner && f.banner.files !== f.banner.inScope) red.push(`files read ${f.banner.files} differs from files in scope ${f.banner.inScope}`);
  // `report.notChecked` (src/core/json-output.js) holds both unread file entries (`{ path, bytes, ... }`)
  // and not-checked module entries (`{ module, reason, kind }`); only file entries are unread files.
  const unread = rep && Array.isArray(rep.notChecked)
    ? rep.notChecked.filter((e) => e && typeof e.path === 'string').length
    : 0;
  if (unread > 0) red.push(`${unread} file(s) were never read (over the per-file limit or binary)`);
  if (rep && rep.coverage && rep.coverage.truncated) red.push('the report says the tree was only partly read (coverage truncated)');
  const crashed = rep && Array.isArray(rep.notCheckedModules) ? rep.notCheckedModules.length : 0;
  if (crashed > 0) red.push(`${crashed} module(s) crashed and were not checked`);
  const blocking = rep && rep.counts && typeof rep.counts.blocking === 'number' ? rep.counts.blocking : null;
  if (blocking === null || blocking === undefined) { if (rep) red.push('blocking findings: not checked (the report carries no count)'); }
  else if (blocking > 0) red.push(`${blocking} blocking finding(s) on main`);
  if (f.estateSubmission) {
    const subCheck = verifyEstateReportSubmission({ ...f.estateSubmission, report: f.signed });
    if (!subCheck.ok) red.push(formatSubmitFailure(subCheck).message);
  }
  if (f.submitError) {
    red.push(formatSubmitFailure(f.submitError).message);
  } else if (f.submitResult && (f.submitResult.ok === false || f.submitResult.accepted === false)) {
    red.push(formatSubmitFailure(f.submitResult).message);
  }
  if (f.estateFreshness) {
    const fresh = evaluateEstateFreshness(f.estateFreshness);
    if (fresh.status !== 'green') {
      const stale = fresh.staleRepos.length ? ` (${fresh.staleRepos.join(', ')})` : '';
      red.push(`estate freshness ${fresh.status} (${ESTATE_FRESH_HOURS}h window): ${fresh.reason}${stale}`);
    }
  }
  const m = f.signed && f.signed.summary && f.signed.summary.modules ? f.signed.summary.modules : {};
  const prov = f.signed && f.signed.provenance && f.signed.provenance.modules ? f.signed.provenance.modules : {};
  const lines = [
    `sha: ${f.sha || 'unknown'}`,
    `files read: ${read === null ? 'not checked' : read} of ${tracked || 'unknown'} tracked`,
    `modules: ${m.passed ?? '?'} passed, ${m.failed ?? '?'} failed, ${(prov.skipped || []).length + (prov.deferred || []).length} not checked (skipped ${(prov.skipped || []).join(', ') || 'none'}; deferred ${(prov.deferred || []).map((d) => d.module).join(', ') || 'none'}), ${crashed} crashed`,
    `blocking findings: ${blocking === null || blocking === undefined ? 'not checked' : blocking}`,
  ];
  return { red, lines };
}

/**
 * Submit a signed full report to the ADR-027 estate intake endpoint.
 * Pre-validates locally when signingKey is provided; never silent on error (exit code 4).
 */
async function submitSignedReport({ signed, intakeUrl, token, repo, commitSha, signingKey, fetchFn = global.fetch }) {
  if (!signed || typeof signed !== 'object') return formatSubmitFailure('signed report is missing');
  if (!intakeUrl || !token || !repo) return formatSubmitFailure('missing intakeUrl, token, or repo');
  const rawBody = JSON.stringify(signed);
  if (signingKey) {
    const precheck = verifyEstateReportSubmission({
      repo,
      tokenRepo: repo,
      signingKey,
      payloadBytes: Buffer.byteLength(rawBody, 'utf8'),
      report: signed,
      commitSha,
    });
    if (!precheck.ok) return formatSubmitFailure(precheck);
  }
  if (typeof fetchFn !== 'function') return formatSubmitFailure('fetch implementation unavailable');
  try {
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'x-gatetest-repo': repo,
    };
    if (commitSha) headers['x-gatetest-commit'] = commitSha;
    const res = await fetchFn(intakeUrl, { method: 'POST', headers, body: rawBody });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.accepted !== true) {
      return formatSubmitFailure({ accepted: false, statusCode: res.status || 500, code: body.code || body.reason || 'rejected', detail: body.detail });
    }
    const label = body.duplicate ? `SUBMIT: DUPLICATE id=${body.id ?? 'unknown'}` : `SUBMIT: ACCEPTED id=${body.id ?? 'unknown'} repo=${repo} sha=${commitSha || 'unknown'}`;
    return { ok: true, exitCode: 0, duplicate: Boolean(body.duplicate), id: body.id ?? null, message: label };
  } catch (err) {
    return formatSubmitFailure(err);
  }
}

function main(dir) {
  const reportName = (() => { const r = readJson(path.join(dir, 'report.json')); return r && typeof r.report === 'string' ? path.basename(r.report) : 'gatetest-report-latest.json'; })();
  const num = (name) => { const t = readText(dir, name); return t === null || t === '' ? null : Number(t); };
  const submitError = readText(dir, 'submit-error.txt');
  const { red, lines } = judge({
    sha: readText(dir, 'sha.txt'),
    report: readJson(path.join(dir, 'report.json')),
    signed: readJson(path.join(dir, 'reports', reportName)),
    banner: parseBanner(readText(dir, 'scan.err')),
    scanExit: num('scan-exit.txt'),
    verifyExit: num('verify-exit.txt'),
    filesTotal: readText(dir, 'files-total.txt'),
    submitError: submitError || undefined,
  });
  for (const l of lines) console.log(l);
  if (red.length === 0) { console.log('VERDICT: GREEN'); return 0; }
  for (const r of red) console.log(`RED: ${r}`);
  console.log('VERDICT: RED');
  return submitError ? SUBMIT_FAILURE_EXIT_CODE : 1;
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: daily-full-scan-verdict.js <dir>'); process.exit(2); }
  process.exit(main(dir));
}

module.exports = { judge, parseBanner, submitSignedReport, MIN_READ_SHARE, SUBMIT_FAILURE_EXIT_CODE };
