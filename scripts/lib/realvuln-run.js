'use strict';
/**
 * Run the RealVuln answer key end to end (ADR-034 section 2, tier 1) and return
 * a result in the shape answer-key-precision.js writes for every dataset, so
 * `node scripts/answer-key-precision.js --dataset realvuln-v3` is the one entry
 * point. Never throws: a framework that cannot be fetched or verified, or a
 * target that cannot be fetched or scanned, is NOT CHECKED with its reason.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { runFreshScan } = require('./fresh-scan-report');
const { ensureDataset, cacheDir } = require('./answer-key-fetch');
const L = require('./realvuln-load');
const R = require('./realvuln-scoring');
const S = require('./answer-key-scoring');
const { ruleIdentity } = require('../../src/core/rule-identity');

const GATETEST = path.join(__dirname, '..', '..', 'bin', 'gatetest.js');
const ROOT = path.join(__dirname, '..', '..');

/** What a finding says it is: its own pattern type, else the types of its details (a secrets finding names each). */
function kindOf(c) {
  if (c.patternType) return String(c.patternType);
  const types = (c.details || []).map((d) => d && d.type).filter(Boolean);
  return types.length ? [...new Set(types)].join('|') : null;
}

/** Failed checks of a JSON report as { file, line, rule, kind }, files relative to the scan root. */
function findingsFromReport(report, root) {
  const prefix = `${S.normPath(root).replace(/\/$/, '')}/`;
  const out = [];
  for (const m of report.results || []) {
    for (const c of m.checks || []) {
      if (c.passed || !c.file) continue;
      const file = S.normPath(c.file);
      const rel = file.startsWith(prefix) ? file.slice(prefix.length) : file;
      out.push({ file: rel, line: Number.isInteger(c.line) ? c.line : null, rule: ruleIdentity({ name: c.name, file }), kind: kindOf(c) });
    }
  }
  return out;
}

function scanTarget(modules, dir) {
  const r = runFreshScan([GATETEST, 'scan', '--module', modules.join(','), '--project', dir, '--json'], {
    cwd: ROOT, maxBuffer: 256 * 1024 * 1024, timeout: 10 * 60 * 1000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  }, { label: 'realvuln' });
  if (r.crash) throw new Error(r.crash);
  if (!r.report) throw new Error(r.noReport || 'the scan wrote no report');
  // "N error(s): ..." is a module that failed on findings; "not applicable" / "NOT CHECKED" is a module that
  // said it did not look (no JS files in a Java repo): kept per target, never read as a clean pass. Anything else is a crash.
  const said = (m) => /^(\d+ error\(s\):|not applicable|NOT CHECKED)/i.test(String(m.error));
  const results = (r.report.results || []).filter((m) => m.error);
  const broken = results.filter((m) => !said(m));
  if (broken.length) throw new Error(`module(s) failed to run: ${broken.map((m) => `${m.module} (${m.error})`).join(', ')}`);
  const notChecked = results.filter((m) => !/^\d+ error/.test(String(m.error))).map((m) => `${m.module}: ${String(m.error).slice(0, 90)}`);
  return { findings: findingsFromReport(r.report, dir), notChecked };
}

/** Names the engine that produced a scan: HEAD plus any uncommitted change under src/ and bin/. A resumed scan is reused only under the same stamp. */
function engineStamp() {
  const run = (args) => spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' }).stdout || '';
  return crypto.createHash('sha256').update(run(['rev-parse', 'HEAD'])).update(run(['diff', 'HEAD', '--', 'src', 'bin'])).digest('hex').slice(0, 16);
}

/** The scan of one target, from the resume cache when `opts.resume` and the stamp match (a long run can then span several foreground calls). */
function cachedScan(ds, sel, dir, deps, opts) {
  const lang = ds.languages[sel.gt.language];
  const file = path.join(cacheDir(), 'realvuln-scans', `${sel.slug}-${sel.gt.commit_sha.slice(0, 12)}.json`);
  const stamp = engineStamp();
  if (opts.resume && fs.existsSync(file)) {
    try {
      const c = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (c.stamp === stamp && c.kinds === true && c.modules.join() === lang.modules.join()) return { ...c, reused: true };
    } catch { /* error-ok: an unreadable cache entry is a miss, the target is scanned again */ }
  }
  const started = Date.now();
  const out = (deps.scan || scanTarget)(lang.modules, dir);
  const entry = { stamp, kinds: true, modules: lang.modules, seconds: Math.round((Date.now() - started) / 1000), ...out };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(entry));
  return { ...entry, reused: false };
}

/** One target: fetch, scan, report. Returns { slug, ..., findings } or { slug, status:'not checked', reason }. */
function runTarget(ds, sel, deps, opts = {}) {
  const { slug, gt } = sel;
  const row = { slug, language: gt.language, loc: gt.loc, commit: gt.commit_sha.slice(0, 12) };
  try {
    const { dir } = (deps.target || L.ensureTarget)(slug, gt);
    const labels = L.labelFilesPresent(dir, gt);
    const { findings, notChecked, seconds, reused } = cachedScan(ds, sel, dir, deps, opts);
    const gone = findings.filter((f) => !fs.existsSync(path.join(dir, f.file))).length;
    return { ...row, status: 'scored', seconds, scanReused: reused, labelFilesMissing: labels.missing, modulesNotChecked: notChecked, findings, findingsOutsideCheckout: gone, gt };
  } catch (err) { // error-ok: the reason is the answer, reported as NOT CHECKED for this target
    return { ...row, status: 'not checked', reason: String(err && err.message ? err.message : err) };
  }
}

/** Doctrine 3 for a key with no per-file control: the paths the scan reports must be the paths the labels use. */
function controls(ds, done) {
  const found = done.reduce((n, d) => n + d.findings.length, 0);
  const outside = done.reduce((n, d) => n + d.findingsOutsideCheckout, 0);
  const onLabelled = done.some((d) => d.findings.some((f) => R.parseGroundTruth(d.gt).entries.some((e) => e.places.some((p) => p.file === f.file))));
  const fixed = ((ds.controls && ds.controls.reach) || []).map((c) => {
    const t = done.find((d) => d.slug === c.repo);
    // A named repository outside tonight's subset is not exercised; it is said so, not passed.
    if (!t) return { kind: 'reach', file: `${c.repo}:${c.file}`, rule: `${c.rule} (repository not in this subset: not exercised)`, ok: true };
    return { kind: 'reach', file: `${c.repo}:${c.file}`, rule: c.rule, ok: t.findings.some((f) => f.file === c.file && S.entryMatches(c.rule, f.rule)) };
  });
  return [
    ...fixed,
    { kind: 'reach', file: `${done.length} targets`, rule: 'a finding on a labelled file', ok: onLabelled },
    { kind: 'path-spelling', file: `${found} findings`, rule: 'every reported file exists in its checkout', ok: found > 0 && outside === 0 },
  ];
}

function scoreRealVuln(ds, map, deps = {}, opts = {}) {
  const base = { ruleScope: ds.ruleScope, id: ds.id, title: ds.title, url: ds.url, sha: ds.sha, ref: ds.ref, license: ds.license, licenseNote: ds.licenseNote, modules: null };
  try {
    const { dir, reused } = (deps.ensure || ensureDataset)(ds);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'benchmark-manifest.json'), 'utf8'));
    const hash = (deps.hash || L.groundTruthHash)(dir);
    if (hash !== ds.groundTruthHash || hash !== manifest.ground_truth_content_hash) {
      throw new Error(`the ground-truth content hash is ${hash}, not the pinned ${ds.groundTruthHash} (manifest says ${manifest.ground_truth_content_hash})`);
    }
    const subset = L.selectSubset(L.readGroundTruth(dir), { max: opts.maxRepos || ds.subset.max, maxLoc: ds.subset.maxLoc, seed: ds.subset.seed, languages: Object.keys(ds.languages) });
    if (!subset.length) throw new Error('no repository qualified for the subset');
    const runs = subset.map((sel) => runTarget(ds, sel, deps, opts));
    const done = runs.filter((r) => r.status === 'scored');
    if (!done.length) throw new Error(`no target could be scanned (${runs[0].reason})`);
    const scored = R.scoreRepos(done.map((d) => ({ gt: d.gt, findings: d.findings })), map, (lang) => ds.languages[lang].ruleScope);
    const ctl = controls(ds, done);
    return {
      ...base, status: ctl.every((c) => c.ok) ? 'scored' : 'scored-untrusted', cacheReused: reused, controls: ctl, trusted: ctl.every((c) => c.ok),
      matcher: 'greedy-v1, file + CWE + 10 lines', subset: { seed: ds.subset.seed, maxLoc: ds.subset.maxLoc, max: opts.maxRepos || ds.subset.max, eligibleCut: subset.length },
      targets: runs.map(({ gt, findings, ...t }) => ({ ...t, findings: findings ? findings.length : undefined })),
      targetsNotChecked: runs.length - done.length, totals: scored.totals, cwes: scored.cwes, rules: scored.rules,
    };
  } catch (err) { // error-ok: reported as NOT CHECKED with the reason, never as a score
    return { ...base, status: 'not checked', reason: String(err && err.message ? err.message : err) };
  }
}

/** The console summary; rankings and pct are answer-key-precision's, passed in so there is one of each. */
function summarise(d, rankings, pct) {
  const t = d.totals;
  const lines = [];
  if (!d.trusted) lines.push(`UNTRUSTED: a control failed: ${d.controls.filter((c) => !c.ok).map((c) => `${c.kind} (${c.rule})`).join('; ')}`);
  lines.push(`targets ${d.targets.length} (${d.targetsNotChecked} not checked); matcher ${d.matcher}`);
  lines.push(`scored vulnerabilities: found ${t.tp}, missed ${t.fn}, recall ${pct(t.recall)}; findings that matched nothing: ${t.fp}; not checked (no rule maps): ${t.notCheckedCwes} CWEs, ${t.notCheckedVulnerable} vulnerabilities`);
  lines.push('CWE      status       items found missed  recall  name');
  for (const c of d.cwes.slice(0, 25)) lines.push(`${c.cwe.padEnd(8)} ${c.status.padEnd(12)} ${String(c.items).padStart(5)} ${String(c.tp).padStart(5)} ${String(c.fn).padStart(6)} ${c.status === 'scored' ? pct(c.recall) : '   n/a'}  ${c.name || ''}`);
  const { worst, best } = rankings(d.rules);
  const row = (r) => `  ${r.rule.padEnd(62)} TP ${r.tp} FP ${r.fp} FN ${r.fn} TN ${r.tn}  precision ${pct(r.precision)} (bound ${pct(r.precisionLowerBound)})  recall ${pct(r.recall)}`;
  lines.push('worst precision:', ...(worst.length ? worst.map(row) : ['  (no mapped rule fired)']), 'best recall:', ...(best.length ? best.map(row) : ['  (none)']));
  return lines;
}

module.exports = { findingsFromReport, scoreRealVuln, runTarget, summarise };
