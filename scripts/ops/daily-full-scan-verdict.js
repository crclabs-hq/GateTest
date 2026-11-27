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

function main(dir) {
  const reportName = (() => { const r = readJson(path.join(dir, 'report.json')); return r && typeof r.report === 'string' ? path.basename(r.report) : 'gatetest-report-latest.json'; })();
  const num = (name) => { const t = readText(dir, name); return t === null || t === '' ? null : Number(t); };
  const { red, lines } = judge({
    sha: readText(dir, 'sha.txt'),
    report: readJson(path.join(dir, 'report.json')),
    signed: readJson(path.join(dir, 'reports', reportName)),
    banner: parseBanner(readText(dir, 'scan.err')),
    scanExit: num('scan-exit.txt'),
    verifyExit: num('verify-exit.txt'),
    filesTotal: readText(dir, 'files-total.txt'),
  });
  for (const l of lines) console.log(l);
  if (red.length === 0) { console.log('VERDICT: GREEN'); return 0; }
  for (const r of red) console.log(`RED: ${r}`);
  console.log('VERDICT: RED');
  return 1;
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: daily-full-scan-verdict.js <dir>'); process.exit(2); }
  process.exit(main(dir));
}

module.exports = { judge, parseBanner, MIN_READ_SHARE };
