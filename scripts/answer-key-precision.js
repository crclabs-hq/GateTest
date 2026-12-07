#!/usr/bin/env node
'use strict';
/**
 * Labelled answer-key precision scorer (ADR-034 stage 1).
 *
 * Fetches pinned public datasets whose labels are known (OWASP Benchmark for
 * Java and Python, Juice Shop's coding-challenge fixes) into a cache OUTSIDE
 * the repository, runs the engine over them, and scores every mapped rule:
 * TP / FP / FN / TN, precision, recall and the 95% lower bound, per rule
 * and per CWE. A dataset that cannot be fetched, verified or scanned is
 * reported NOT CHECKED with its reason, never skipped silently, and a failed
 * control marks its numbers untrusted.
 *
 *   node scripts/answer-key-precision.js [--dataset id[,id]] [--out-dir dir]
 *                                        [--date YYYY-MM-DD] [--repos N] [--resume] [--list]
 *   env GATETEST_ANSWER_KEY_DIR   cache directory (default ~/.cache/gatetest-answer-keys)
 *
 * Exit: 0 every selected dataset scored with passing controls; 1 otherwise.
 * `--write-verdicts` is reserved (see parseArgs): not implemented here.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { runFreshScan } = require('./lib/fresh-scan-report');
const { ensureDataset } = require('./lib/answer-key-fetch');
const RV = require('./lib/realvuln-run');
const S = require('./lib/answer-key-scoring');
const { ruleIdentity } = require('../src/core/rule-identity');
const {
  filterCleanVulCommitPair,
  clopperPearsonLowerBound,
  scoreAnswerKeyStage2,
  assertNoLabCacheInRepo,
} = require('../src/core/answer-key-stage2');

const ROOT = path.join(__dirname, '..');
const GATETEST = path.join(ROOT, 'bin', 'gatetest.js');
const KEY_DIR = path.join(ROOT, 'reliability-corpus', 'answer-keys');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const round4 = (n) => (n === null || n === undefined ? null : Math.round(n * 10000) / 10000);

function parseArgs(argv) {
  const o = {
    datasets: null, outDir: KEY_DIR, date: new Date().toISOString().slice(0, 10),
    list: false, repos: null, resume: false, stage2Pairs: null, checkHygiene: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dataset') { o.datasets = String(argv[++i] || '').split(',').filter(Boolean); }
    else if (a === '--out-dir') o.outDir = path.resolve(argv[++i]);
    else if (a === '--date') o.date = argv[++i];
    else if (a === '--list') o.list = true;
    else if (a === '--resume') o.resume = true;
    else if (a === '--repos') o.repos = Number(argv[++i]);
    else if (a === '--stage2-pairs') o.stage2Pairs = path.resolve(argv[++i]);
    else if (a === '--check-hygiene') o.checkHygiene = true;
    else if (a === '--write-verdicts') throw new Error('--write-verdicts is reserved and not implemented: the verdict combiner is being changed (accumulate-across-files), so no answer-key verdicts are written yet (ADR-034 stage 2)');
    else throw new Error(`unknown option ${a}`);
  }
  if (o.repos !== null && !(Number.isInteger(o.repos) && o.repos > 0)) throw new Error('--repos must be a positive integer');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.date)) throw new Error(`--date must be YYYY-MM-DD, got ${o.date}`);
  return o;
}

/** Verify no lab-cache directories or raw benchmark artifacts are tracked in git (ADR-034 GT-F.316). */
function verifyRepoLabCacheHygiene(repoRoot = ROOT, trackedFiles = null) {
  let files = trackedFiles;
  if (!Array.isArray(files)) {
    const res = spawnSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (res.error || res.status !== 0) {
      return { clean: false, status: 'NOT CHECKED', violations: ['unable to enumerate tracked repository files via git ls-files'] };
    }
    files = String(res.stdout || '').split(/\r?\n/).filter(Boolean);
  }
  const check = assertNoLabCacheInRepo(files);
  return { ...check, status: check.clean ? 'PASSED' : 'BLOCKED' };
}

/** Score ADR-034 Stage 2 fix-commit pairs via CleanVul filtering, control pairs, and exact Clopper-Pearson lower bounds. */
function scoreStage2Pairs({ pairs, findingsByKey, options = {} }) {
  const list = Array.isArray(pairs) ? pairs : [];
  const cleanVul = { checked: 0, accepted: 0, rejected: 0, rejectedIds: [] };
  for (const p of list) {
    const hasShas = Boolean(p && (p.preFixSha !== undefined || p.fixSha !== undefined));
    if (options.enforceCleanVul === true || (options.enforceCleanVul !== false && hasShas)) {
      cleanVul.checked += 1;
      const cv = filterCleanVulCommitPair(p);
      if (cv.accepted) cleanVul.accepted += 1;
      else {
        cleanVul.rejected += 1;
        cleanVul.rejectedIds.push(p && (p.id || p.key) ? String(p.id || p.key) : '(missing-id)');
      }
    }
  }
  const scored = scoreAnswerKeyStage2(list, findingsByKey, options);
  const ruleList = Object.values(scored.rules);
  let tp = 0; let fp = 0; let fn = 0;
  for (const r of ruleList) { tp += r.tp; fp += r.fp; fn += r.fn; }
  const fired = tp + fp;
  const alpha = options.alpha ?? 0.05;
  const overallLb = fired > 0 ? round4(clopperPearsonLowerBound(tp, fired, alpha)) : null;
  const status = scored.pairsScored === 0 || scored.uncheckedKeys.length > 0 || ruleList.some((r) => r.status === 'NOT CHECKED')
    ? 'NOT CHECKED'
    : (ruleList.some((r) => r.status === 'BLOCKED') ? 'BLOCKED' : 'PASSED');
  return {
    status,
    pairsScored: scored.pairsScored,
    uncheckedKeys: scored.uncheckedKeys,
    cleanVul,
    totals: {
      tp, fp, fn,
      precision: fired > 0 ? round4(tp / fired) : null,
      recall: tp + fn > 0 ? round4(tp / (tp + fn)) : null,
      clopperPearsonLower95: overallLb,
    },
    rules: scored.rules,
  };
}

/** Labelled items of one fetched dataset: { items, excluded, bad }. */
function loadItems(ds, dir, map) {
  if (ds.kind === 'owasp-benchmark') {
    const text = fs.readFileSync(path.join(dir, ds.labelFile), 'utf8');
    const { items, bad } = S.parseBenchmarkCsv(text, ds);
    const present = items.filter((i) => fs.existsSync(path.join(dir, i.file)));
    return { items: S.relativeTo(present, ds.scanRoot), excluded: {}, bad, missingFiles: items.length - present.length };
  }
  if (ds.kind === 'juice-shop-codefixes') {
    const names = fs.readdirSync(path.join(dir, ds.testDir));
    const { items, excluded } = S.juiceShopItems(names, map.juiceShopChallengeCwe, ds);
    return { items: S.relativeTo(items, ds.scanRoot), excluded, bad: [], missingFiles: 0 };
  }
  throw new Error(`unknown dataset kind ${ds.kind}`);
}

/** Every failed check that names a file, as { file, rule } relative to the scan root. */
function findingsFromReport(report, root) {
  const out = [];
  const prefix = `${S.normPath(root).replace(/\/$/, '')}/`;
  for (const m of report.results || []) {
    for (const c of m.checks || []) {
      if (c.passed || !c.file) continue;
      let file = S.normPath(c.file);
      if (file.startsWith(prefix)) file = file.slice(prefix.length);
      out.push({ file, rule: ruleIdentity({ name: c.name, file }) });
    }
  }
  return out;
}

/** Run the engine over the dataset. Throws NOT CHECKED reasons; returns { findings, modules }. */
function scanDataset(ds, dir, run = runFreshScan) {
  const root = path.join(dir, ds.scanRoot);
  const r = run([GATETEST, 'scan', '--module', ds.modules.join(','), '--project', root, '--json'], {
    cwd: ROOT, maxBuffer: 256 * 1024 * 1024, timeout: 20 * 60 * 1000,
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  }, { label: `answer-key-${ds.id}` });
  if (r.crash) throw new Error(r.crash);
  if (!r.report) throw new Error(r.noReport || 'the scan wrote no report');
  const modules = (r.report.results || []).map((m) => ({ module: m.module, status: m.status, error: m.error || null }));
  // A module that failed ON FINDINGS carries "N error(s): ..."; any other error text is a crash.
  const broken = modules.filter((m) => m.error && !/^\d+ error\(s\):/.test(String(m.error)));
  if (broken.length) throw new Error(`module(s) failed to run: ${broken.map((m) => `${m.module} (${m.error})`).join(', ')}`);
  return { findings: findingsFromReport(r.report, root), modules };
}

/** One dataset, end to end. Never throws: a failure becomes status "not checked" with a reason. */
function scoreOne(ds, map, deps = {}, opts = {}) {
  if (ds.kind === 'realvuln') return RV.scoreRealVuln(ds, map, deps, opts);
  const base = { ruleScope: ds.ruleScope, id: ds.id, title: ds.title, url: ds.url, sha: ds.sha, ref: ds.ref, license: ds.license, licenseNote: ds.licenseNote, modules: ds.modules };
  if (ds.kind === 'stage2-pairs') {
    try {
      const loaded = deps.loadStage2
        ? deps.loadStage2(ds)
        : { pairs: ds.pairs || readJson(ds.pairsFile), findingsByKey: ds.findingsByKey || readJson(ds.findingsFile) };
      const s2 = scoreStage2Pairs({
        pairs: loaded.pairs, findingsByKey: loaded.findingsByKey,
        options: { alpha: ds.alpha, provenBound: ds.provenBound, enforceCleanVul: ds.enforceCleanVul },
      });
      const trusted = s2.pairsScored > 0 && s2.uncheckedKeys.length === 0;
      return {
        ...base, kind: 'stage2-pairs', status: trusted ? 'scored' : 'not checked', trusted,
        stage2Status: s2.status, pairsScored: s2.pairsScored, uncheckedKeys: s2.uncheckedKeys,
        cleanVul: s2.cleanVul, totals: s2.totals, rules: Object.values(s2.rules), cwes: [],
      };
    } catch (err) { // error-ok — reported as NOT CHECKED, never a score
      return { ...base, kind: 'stage2-pairs', status: 'not checked', reason: String(err && err.message ? err.message : err) };
    }
  }
  try {
    const { dir, reused } = (deps.ensure || ensureDataset)(ds);
    const { items, excluded, bad, missingFiles } = loadItems(ds, dir, map);
    if (!items.length) throw new Error('the label file produced no labelled items');
    const { findings, modules } = (deps.scan || scanDataset)(ds, dir);
    const scored = S.scoreDataset(items, findings, map, ds.ruleScope);
    const controls = S.checkControls(ds.controls, findings);
    const trusted = controls.length > 0 && controls.every((c) => c.ok);
    const totals = S.totals(scored.cwes);
    const fired = totals.tp + totals.fp;
    totals.clopperPearsonLower95 = fired > 0 ? round4(clopperPearsonLowerBound(totals.tp, fired)) : null;
    return {
      ...base, status: trusted ? 'scored' : 'scored-untrusted', cacheReused: reused, controls, trusted,
      items: items.length, vulnerableItems: items.filter((i) => i.vulnerable).length,
      excludedChallenges: excluded, malformedLabelRows: bad.length, labelFilesMissing: missingFiles,
      modulesRun: modules, findingsOnDataset: findings.length,
      totals, cwes: scored.cwes, rules: scored.rules, unlabelled: scored.unlabelled,
    };
  } catch (err) { // error-ok — the reason is the answer: reported as NOT CHECKED, never as a score
    return { ...base, status: 'not checked', reason: String(err && err.message ? err.message : err) };
  }
}

const pct = (n) => (n === null || n === undefined ? '  n/a' : `${(n * 100).toFixed(1)}%`.padStart(6));

function rankings(rules) {
  const fired = rules.filter((r) => r.tp + r.fp > 0);
  const worst = [...fired].sort((a, b) => a.precision - b.precision || b.fp - a.fp).slice(0, 10);
  const best = rules.filter((r) => r.tp > 0)
    .sort((a, b) => b.recall - a.recall || b.tp - a.tp || a.rule.localeCompare(b.rule)).slice(0, 10);
  return { worst, best };
}

function summarise(d) {
  const lines = [`\n== ${d.title} (${d.license || 'stage2'}, ${(d.sha || 'stage2').slice(0, 10)}) ==`];
  if (d.status === 'not checked') return [...lines, `NOT CHECKED: ${d.reason || `${(d.uncheckedKeys || []).length} unchecked key(s)`}`];
  if (d.kind === 'stage2-pairs') {
    const t = d.totals;
    lines.push(`stage-2 pairs scored ${d.pairsScored} (unchecked ${d.uncheckedKeys.length}); TP ${t.tp} FP ${t.fp} FN ${t.fn}; precision ${pct(t.precision)} (CP-95 ${pct(t.clopperPearsonLower95)}) recall ${pct(t.recall)}; status ${d.stage2Status}`);
    return lines;
  }
  if (d.matcher) return [...lines, ...RV.summarise(d, rankings, pct)];
  if (!d.trusted) lines.push(`UNTRUSTED: a control failed: ${d.controls.filter((c) => !c.ok).map((c) => `${c.kind} ${c.rule} @ ${c.file}`).join('; ')}`);
  const t = d.totals;
  lines.push(`items ${d.items} (${d.vulnerableItems} vulnerable); scored TP ${t.tp} FP ${t.fp} FN ${t.fn} TN ${t.tn}; precision ${pct(t.precision)} recall ${pct(t.recall)}; not checked (no rule maps): ${t.notCheckedItems} items, ${t.notCheckedVulnerable} vulnerable`);
  lines.push('CWE      status       items  TP   FP   FN   TN   recall  name');
  for (const c of d.cwes) {
    lines.push(`${String(c.cwe).padEnd(8)} ${c.status.padEnd(12)} ${String(c.items).padStart(5)} ${String(c.tp).padStart(4)} ${String(c.fp).padStart(4)} ${String(c.fn).padStart(4)} ${String(c.tn || 0).padStart(4)} ${c.status === 'scored' ? pct(c.recall) : '   n/a'}  ${c.name || ''}${c.reason ? ` (${c.reason})` : ''}`);
  }
  const { worst, best } = rankings(d.rules);
  const row = (r) => `  ${r.rule.padEnd(62)} TP ${r.tp} FP ${r.fp} FN ${r.fn} TN ${r.tn}  precision ${pct(r.precision)} (bound ${pct(r.precisionLowerBound)})  recall ${pct(r.recall)}`;
  lines.push('worst precision:', ...(worst.length ? worst.map(row) : ['  (no mapped rule fired on this key)']));
  lines.push('best recall:', ...(best.length ? best.map(row) : ['  (none)']));
  return lines;
}

/** One compact JSON line per array entry (matching generate-rule-standing.js). */
function formatResultsJson(doc) {
  const onePerLineKeys = new Set(['controls', 'modulesRun', 'cwes', 'rules', 'targets']);
  const fmtDs = (ds) => {
    const entries = Object.entries(ds).map(([k, v]) => {
      if (onePerLineKeys.has(k) && Array.isArray(v)) {
        if (!v.length) return `      ${JSON.stringify(k)}: []`;
        return `      ${JSON.stringify(k)}: [\n${v.map((item) => `        ${JSON.stringify(item)}`).join(',\n')}\n      ]`;
      }
      return `      ${JSON.stringify(k)}: ${JSON.stringify(v)}`;
    });
    return `    {\n${entries.join(',\n')}\n    }`;
  };
  const top = Object.entries(doc).map(([k, v]) => {
    if (k === 'datasets' && Array.isArray(v)) {
      if (!v.length) return '  "datasets": []';
      return `  "datasets": [\n${v.map(fmtDs).join(',\n')}\n  ]`;
    }
    return `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  });
  return `{\n${top.join(',\n')}\n}\n`;
}

function main(argv, deps = {}) {
  const opts = parseArgs(argv);
  if (opts.checkHygiene) {
    const hygiene = verifyRepoLabCacheHygiene(deps.repoRoot || ROOT, deps.repoFiles || null);
    console.log(`lab-cache hygiene: ${hygiene.status} (${hygiene.violations.length} violation(s))`);
    for (const v of hygiene.violations) console.error(`  - ${v}`);
    return hygiene.clean ? 0 : 1;
  }
  const manifest = readJson(path.join(KEY_DIR, 'datasets.json'));
  const map = readJson(path.join(KEY_DIR, 'map.json'));
  if (opts.list) { for (const d of manifest.datasets) console.log(`${d.id}\t${d.license}\t${d.sha}\t${d.url}`); return 0; }
  const hygiene = verifyRepoLabCacheHygiene(deps.repoRoot || ROOT, deps.repoFiles || null);
  if (!hygiene.clean) throw new Error(`lab-cache hygiene ${hygiene.status}: ${hygiene.violations.join(', ')}`);
  if (opts.stage2Pairs) {
    const payload = readJson(opts.stage2Pairs);
    const s2 = scoreStage2Pairs({ pairs: payload.pairs, findingsByKey: payload.findingsByKey, options: payload.options || {} });
    fs.mkdirSync(opts.outDir, { recursive: true });
    const out = path.join(opts.outDir, `stage2-results-${opts.date}.json`);
    fs.writeFileSync(out, `${JSON.stringify({ schema: 1, date: opts.date, ...s2 }, null, 2)}\n`);
    console.log(`stage-2 (${s2.status}): ${s2.pairsScored} pairs scored, ${s2.uncheckedKeys.length} unchecked -> ${out}`);
    return s2.status === 'PASSED' ? 0 : 1;
  }
  // An opt-in dataset (RealVuln: tens of targets fetched and scanned) runs only when named.
  const wanted = opts.datasets || manifest.datasets.filter((d) => !d.optIn).map((d) => d.id);
  const unknown = wanted.filter((id) => !manifest.datasets.some((d) => d.id === id));
  if (unknown.length) throw new Error(`unknown dataset ${unknown.join(', ')} (known: ${manifest.datasets.map((d) => d.id).join(', ')})`);
  const results = manifest.datasets.filter((d) => wanted.includes(d.id)).map((d) => scoreOne(d, map, deps, { maxRepos: opts.repos, resume: opts.resume }));
  const doc = {
    schema: 1, generatedAt: new Date().toISOString(), date: opts.date,
    engine: require('../package.json').version,
    caveat: 'Synthetic suites over-represent clean patterns; a finding absent on a labelled file also covers a file the engine did not analyse (the reach control proves the scan reached the key). Rule standing from a key is capped at warning unless real-code evidence agrees (ADR-034 section 2).',
    datasets: results,
  };
  fs.mkdirSync(opts.outDir, { recursive: true });
  const out = path.join(opts.outDir, `results-${opts.date}.json`);
  fs.writeFileSync(out, formatResultsJson(doc));
  for (const d of results) console.log(summarise(d).join('\n'));
  console.log(`\nWrote ${out}`);
  const bad = results.filter((d) => d.status !== 'scored');
  if (bad.length) console.log(`NOT CHECKED OR UNTRUSTED: ${bad.map((d) => `${d.id} (${d.status})`).join(', ')}`);
  return bad.length ? 1 : 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { // error-ok — printed, exit 2
    process.stderr.write(`answer-key-precision: ${err.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = {
  parseArgs, loadItems, findingsFromReport, scoreOne, scoreStage2Pairs,
  verifyRepoLabCacheHygiene, rankings, formatResultsJson, main,
};
