#!/usr/bin/env node
'use strict';
/**
 * Weekly unseen holdout scan (ADR-034 section 2, tier 7). Clones every
 * repository of reliability-corpus/holdout/list.json at its pinned commit into
 * the lab cache (never into this repository), runs the FULL suite and every
 * audit pack over each, and writes the raw findings for the judging harness:
 *
 *   <out>/<id>/scan-report.json            the full-suite JSON report
 *   <out>/<id>/packs/<pack>/report.json    each audit pack's report (+ report.sarif.json)
 *   <out>/manifest[-<k>of<N>].json         per repo: url, sha, CHECKOUT PATH, language,
 *                                          scan and per-pack status, and what was not checked
 *
 * A repository that could not be fetched, or whose scan wrote no report, is NOT
 * CHECKED with its reason and the run exits 1: a missing repo is never a clean
 * repo (Doctrine 1). Findings are not failures here; this script measures, the
 * judges decide. The list is never tuned against (ADR-034 section 7).
 *
 *   node scripts/holdout-scan.js [--out-dir dir] [--list file] [--repo id[,id]]
 *                                [--shard k/N] [--limit N] [--no-packs] [--dry-run]
 *   env GATETEST_ANSWER_KEY_DIR   lab cache (default ~/.cache/gatetest-answer-keys)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { runFreshScan } = require('./lib/fresh-scan-report');
const { cacheDir } = require('./lib/answer-key-fetch');
const { fetchCommit } = require('./lib/realvuln-load');
const { readList, validateHoldoutManifest, LIST_PATH } = require('./lib/holdout-list');
const {
  DEFAULT_MAX_PER_RULE,
  DEFAULT_MAX_PER_REPO,
  DEFAULT_MAX_TOTAL,
  sampleHoldoutFindings,
} = require('../src/core/weekly-holdout-job');
const { isBlockingCheck } = require('../src/core/confidence');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'gatetest.js');
const AUDIT = path.join(ROOT, 'scripts', 'lib', 'first-party-audit-cli.js');
const MIN = 60 * 1000;

function parseArgs(argv) {
  const o = {
    outDir: path.join(ROOT, '.gatetest-holdout', 'out'),
    list: LIST_PATH, repos: null, shard: null, limit: null,
    packs: true, dryRun: false, strictManifest: false,
    seed: null, maxPerRule: DEFAULT_MAX_PER_RULE, maxPerRepoPerRule: DEFAULT_MAX_PER_REPO,
    maxTotal: DEFAULT_MAX_TOTAL, sampleOut: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out-dir') o.outDir = path.resolve(argv[++i]);
    else if (a === '--list') o.list = path.resolve(argv[++i]);
    else if (a === '--repo') o.repos = String(argv[++i] || '').split(',').filter(Boolean);
    else if (a === '--shard') { const m = /^(\d+)\/(\d+)$/.exec(argv[++i] || ''); if (!m || +m[1] < 1 || +m[1] > +m[2]) throw new Error('--shard must be k/N with 1 <= k <= N'); o.shard = [+m[1], +m[2]]; }
    else if (a === '--limit') o.limit = Number(argv[++i]);
    else if (a === '--no-packs') o.packs = false;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--strict-manifest') o.strictManifest = true;
    else if (a === '--seed') o.seed = String(argv[++i] || '').trim();
    else if (a === '--max-per-rule') o.maxPerRule = Number(argv[++i]);
    else if (a === '--max-per-repo-per-rule') o.maxPerRepoPerRule = Number(argv[++i]);
    else if (a === '--max-total') o.maxTotal = Number(argv[++i]);
    else if (a === '--sample-out') o.sampleOut = path.resolve(argv[++i]);
    else throw new Error(`unknown option ${a}`);
  }
  if (o.limit !== null && !(Number.isInteger(o.limit) && o.limit > 0)) throw new Error('--limit must be a positive integer');
  if (!(Number.isInteger(o.maxPerRule) && o.maxPerRule > 0)) throw new Error('--max-per-rule must be a positive integer');
  if (!(Number.isInteger(o.maxPerRepoPerRule) && o.maxPerRepoPerRule > 0)) throw new Error('--max-per-repo-per-rule must be a positive integer');
  if (!(Number.isInteger(o.maxTotal) && o.maxTotal > 0)) throw new Error('--max-total must be a positive integer');
  return o;
}

/** The repositories this invocation owns: --repo, then every N-th from k (so each repo is in exactly one shard), then --limit. */
function select(repos, o) {
  let out = o.repos ? repos.filter((r) => o.repos.includes(r.id)) : repos;
  if (o.repos && out.length !== o.repos.length) throw new Error(`unknown holdout repo in ${o.repos.join(',')}`);
  if (o.shard) out = out.filter((_, i) => i % o.shard[1] === o.shard[0] - 1);
  return o.limit ? out.slice(0, o.limit) : out;
}

/** The pinned checkout in the lab cache; a cached one is reused only while its HEAD still equals the pin. */
function ensureCheckout(r, env = process.env) {
  const dest = path.join(cacheDir(env), 'holdout', r.id, r.sha);
  const head = fs.existsSync(path.join(dest, '.git')) ? spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dest, encoding: 'utf8' }) : null;
  if (!head || head.status !== 0 || head.stdout.trim() !== r.sha) fetchCommit(r.url, r.sha, dest);
  return dest;
}

function runScan(dir, outDir) {
  const t = Date.now();
  const r = runFreshScan([CLI, 'scan', '--suite', 'full', '--project', dir, '--json'], {
    cwd: ROOT, maxBuffer: 512 * 1024 * 1024, timeout: 25 * MIN, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  }, { label: 'holdout' });
  const elapsedMs = Date.now() - t;
  const seconds = Math.round(elapsedMs / 1000);
  if (r.crash) return { status: 'not checked', reason: r.crash, seconds, elapsedMs };
  if (!r.reportText) return { status: 'not checked', reason: r.noReport || 'the scan wrote no report', seconds, elapsedMs };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'scan-report.json'), r.reportText);
  const checksSummary = r.report && r.report.summary && r.report.summary.checks;
  const blockingErrors = checksSummary && Number.isInteger(checksSummary.blockingErrors) ? checksSummary.blockingErrors : null;
  const unparsedFiles = r.report ? countUnparsedFiles(r.report) : 1;
  const gateStatus = (r.report && r.report.gateStatus)
    || (blockingErrors !== null
      ? (blockingErrors > 0 ? 'BLOCKED' : (unparsedFiles > 0 ? 'NOT CHECKED' : 'PASSED'))
      : null);
  return { status: 'scanned', gateStatus, blockingErrors, unparsedFiles, exit: r.res.status, seconds, elapsedMs, report: 'scan-report.json' };
}

/** Every pack under packs/ except the SDK, by directory name. */
const packIds = () => fs.readdirSync(path.join(ROOT, 'packs'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_')).map((d) => d.name).sort();

/** One pack over one checkout. Exit 0/1 = PASSED-ADVISORY/BLOCKED, 2 = NOT CHECKED (a paid pack, a missing input); anything else is a crash. */
function runPack(pack, dir, outDir) {
  const dest = path.join(outDir, 'packs', pack);
  const t = Date.now();
  const r = spawnSync(process.execPath, [AUDIT, dir, `--profile=${pack}`, '--format=json,sarif', `--out-dir=${dest}`], {
    cwd: ROOT, encoding: 'utf8', timeout: 10 * MIN, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  });
  const seconds = Math.round((Date.now() - t) / 1000);
  const base = { pack, seconds, exit: r.status };
  if (r.error || r.status === null || ![0, 1, 2].includes(r.status)) return { ...base, status: 'not checked', reason: r.error ? r.error.message : `exit ${r.status}: ${String(r.stderr || '').trim().slice(-200)}` };
  const have = (f) => (fs.existsSync(path.join(dest, f)) ? `packs/${pack}/${f}` : null);
  return { ...base, status: r.status === 2 ? 'not checked' : 'ran', verdict: r.status === 1 ? 'BLOCKED' : r.status === 2 ? 'NOT CHECKED' : 'PASSED or ADVISORY', report: have('report.json'), sarif: have('report.sarif.json') };
}

function scanRepo(r, o) {
  const row = { id: r.id, url: r.url, sha: r.sha, language: r.language };
  try {
    const dir = ensureCheckout(r);
    const outDir = path.join(o.outDir, r.id);
    const scan = runScan(dir, outDir);
    const packs = o.packs ? packIds().map((p) => runPack(p, dir, outDir)) : [];
    const ok = scan.status === 'scanned';
    return { ...row, checkout: dir, status: ok ? 'scanned' : 'not checked', scan, packs, notChecked: [...(ok ? [] : [`full suite: ${scan.reason}`]), ...packs.filter((p) => p.status !== 'ran').map((p) => `pack ${p.pack}: ${p.reason || p.verdict}`)] };
  } catch (err) { // error-ok: the reason is the answer, reported as NOT CHECKED
    return { ...row, status: 'not checked', notChecked: [String(err && err.message ? err.message : err)] };
  }
}

const UNPARSED_CHECK_STATUSES = new Set([
  'parse_error', 'parser_unavailable', 'not_checked_minified', 'file_too_large', 'file_unreadable', 'unparsed',
]);
const FILE_NOT_CHECKED_KINDS = new Set(['file-too-large', 'file-unreadable', 'parse-error', 'parser-unavailable']);
const normUnparsedPath = (p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * Count distinct unparsed/skipped source files reported by a GateTest JSON report:
 * explicit integer counters, summary.notChecked file-skip entries, and per-module
 * `notChecked: true` parse/parser-unavailable/minified checks (deduplicated by path).
 */
function countUnparsedFiles(report) {
  if (!report || typeof report !== 'object') return 1;
  let explicitCount = 0;
  if (Number.isInteger(report.unparsedFiles) && report.unparsedFiles > 0) explicitCount += report.unparsedFiles;
  else if (report.summary && Number.isInteger(report.summary.unparsedFiles) && report.summary.unparsedFiles > 0) {
    explicitCount += report.summary.unparsedFiles;
  }
  const paths = new Set();
  let unnamed = 0;
  const summaryNotChecked = report.summary && Array.isArray(report.summary.notChecked) ? report.summary.notChecked : [];
  for (const nc of summaryNotChecked) {
    if (!nc || typeof nc !== 'object') continue;
    const fp = normUnparsedPath(nc.path || nc.file);
    if (fp) paths.add(fp);
    else if (FILE_NOT_CHECKED_KINDS.has(nc.kind)) unnamed += 1;
  }
  for (const mod of report.results || []) {
    if (Number.isInteger(mod.unparsedFiles) && mod.unparsedFiles > 0) explicitCount += mod.unparsedFiles;
    for (const c of mod.checks || []) {
      if (!c || c.notChecked !== true) continue;
      if (Array.isArray(c.files) && c.files.length > 0) {
        for (const f of c.files) {
          const fp = normUnparsedPath(f);
          if (fp) paths.add(fp);
        }
        if (Number.isInteger(c.unparsedCount) && c.unparsedCount > c.files.length) {
          unnamed += c.unparsedCount - c.files.length;
        }
        continue;
      }
      if (Number.isInteger(c.unparsedCount) && c.unparsedCount > 0) {
        unnamed += c.unparsedCount;
        continue;
      }
      if (typeof c.file === 'string' && c.file.trim()) {
        paths.add(normUnparsedPath(c.file));
        continue;
      }
      const msg = String(c.message || '');
      const parsedMatch = /\b(\d+)\s+file\(s\)\s+could not be parsed\b/i.exec(msg);
      if (parsedMatch || UNPARSED_CHECK_STATUSES.has(c.status)) {
        const expected = parsedMatch ? Number(parsedMatch[1]) : 1;
        const paren = /\(([^()]+)\)\s*$/.exec(msg);
        const listed = paren
          ? paren[1].split(',').map(normUnparsedPath).filter((p) => p && !/^\+\d+\s+more$/i.test(p))
          : [];
        for (const fp of listed) paths.add(fp);
        if (expected > listed.length) unnamed += expected - listed.length;
      }
    }
  }
  return explicitCount + paths.size + unnamed;
}

/** Extract blocking findings and unparsed file count from one repo's scan-report.json. */
function extractBlockingFindings(report, repoRow) {
  const findings = [];
  if (!report || typeof report !== 'object') return { findings, unparsedFiles: 1 };
  const unparsedFiles = countUnparsedFiles(report);
  const repo = repoRow.id || repoRow.url || '';
  const commit = repoRow.sha || '';
  for (const mod of report.results || []) {
    for (const c of mod.checks || []) {
      if (!c || c.passed || c.notChecked || !c.file) continue;
      if (c.blocking === false || c.wouldBlock === false) continue;
      if (!isBlockingCheck(c)) continue;
      findings.push({
        ruleId: c.ruleId || ruleIdentity({ name: c.name, file: c.file }),
        repo, commit,
        file: c.file,
        line: Number.isInteger(c.line) ? c.line : null,
        severity: c.severity || 'error',
        message: c.message || c.name || '',
      });
    }
  }
  return { findings, unparsedFiles };
}

/** Deterministically sample blocking findings across scanned holdout repos via ADR-034 weekly-holdout-job. */
function buildHoldoutSample({
  list, rows = [], outDir = null, seed = null,
  maxPerRule = DEFAULT_MAX_PER_RULE, maxPerRepoPerRule = DEFAULT_MAX_PER_REPO,
  maxTotal = DEFAULT_MAX_TOTAL, findings = null, unparsedFiles = null,
  elapsedMs = null, generatedAt = null,
}) {
  const allFindings = Array.isArray(findings) ? [...findings] : [];
  let totalUnparsed = Number.isInteger(unparsedFiles) && unparsedFiles >= 0 ? unparsedFiles : 0;
  const repoSummaries = [];
  if (!Array.isArray(findings)) {
    for (const row of rows) {
      const scanMs = row.scan && Number.isInteger(row.scan.elapsedMs) ? row.scan.elapsedMs : null;
      const baseSummary = {
        id: row.id || null, url: row.url || null, sha: row.sha || null,
        language: row.language || null, status: row.status || 'not checked', elapsedMs: scanMs,
      };
      if (row.status !== 'scanned') {
        totalUnparsed += 1;
        repoSummaries.push({ ...baseSummary, gateStatus: 'NOT CHECKED', blockingTotal: 0, unparsedFiles: 1 });
        continue;
      }
      const reportPath = outDir && row.scan && row.scan.report ? path.join(outDir, row.id, row.scan.report) : null;
      if (!reportPath || !fs.existsSync(reportPath)) {
        totalUnparsed += 1;
        repoSummaries.push({ ...baseSummary, gateStatus: 'NOT CHECKED', blockingTotal: 0, unparsedFiles: 1 });
        continue;
      }
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      const extracted = extractBlockingFindings(report, row);
      allFindings.push(...extracted.findings);
      totalUnparsed += extracted.unparsedFiles;
      const gateStatus = (row.scan && row.scan.gateStatus)
        || (extracted.findings.length > 0 ? 'BLOCKED' : (extracted.unparsedFiles > 0 ? 'NOT CHECKED' : 'PASSED'));
      repoSummaries.push({
        ...baseSummary,
        gateStatus,
        blockingTotal: extracted.findings.length,
        unparsedFiles: extracted.unparsedFiles,
      });
    }
  }
  const effectiveSeed = (typeof seed === 'string' && seed.trim())
    || (list && typeof list.seed === 'string' && list.seed.trim())
    || (list && list.week ? `holdout-${list.week}` : '');
  const sample = sampleHoldoutFindings({
    findings: allFindings, seed: effectiveSeed, maxPerRule, maxPerRepoPerRule, maxTotal, unparsedFiles: totalUnparsed,
  });
  return {
    schema: 1,
    week: (list && list.week) || null,
    generatedAt: generatedAt || new Date().toISOString(),
    elapsedMs: Number.isInteger(elapsedMs) && elapsedMs >= 0 ? elapsedMs : null,
    repoCount: rows.length,
    blockingTotal: allFindings.length,
    ...sample,
    sampledBlockingFindings: sample.sampled,
    repos: repoSummaries,
  };
}

function main(argv) {
  const o = parseArgs(argv);
  const list = readList(o.list, { strict: o.strictManifest });
  const manifestValidation = o.strictManifest
    ? validateHoldoutManifest(list)
    : validateHoldoutManifest(list, { minRepos: 1 });
  const todo = select(list.repos, o);
  if (o.dryRun) { for (const r of todo) console.log(`${r.id}\t${r.language}\t${r.sha}`); return 0; }
  fs.mkdirSync(o.outDir, { recursive: true });
  const startedAt = Date.now();
  const rows = todo.map((r) => { const row = scanRepo(r, o); console.log(`${row.status.padEnd(11)} ${r.id} (${row.scan ? row.scan.seconds : 0}s)`); return row; });
  const elapsedMs = Date.now() - startedAt;
  const elapsedSeconds = Math.round(elapsedMs / 1000);
  const generatedAt = new Date().toISOString();
  const sampleDoc = buildHoldoutSample({
    list, rows, outDir: o.outDir, seed: o.seed,
    maxPerRule: o.maxPerRule, maxPerRepoPerRule: o.maxPerRepoPerRule, maxTotal: o.maxTotal,
    elapsedMs, generatedAt,
  });
  const sampleName = o.shard ? `sample-${o.shard[0]}of${o.shard[1]}.json` : 'sample.json';
  const samplePath = o.sampleOut || path.join(o.outDir, sampleName);
  fs.mkdirSync(path.dirname(samplePath), { recursive: true });
  fs.writeFileSync(samplePath, `${JSON.stringify(sampleDoc, null, 2)}\n`);
  const name = o.shard ? `manifest-${o.shard[0]}of${o.shard[1]}.json` : 'manifest.json';
  const doc = {
    schema: 1, week: list.week, generatedAt, elapsedMs, elapsedSeconds,
    engine: require('../package.json').version, suite: 'full', packs: o.packs ? packIds() : [],
    manifestValidation: { status: manifestValidation.status, repoCount: manifestValidation.repoCount, violations: manifestValidation.violations },
    sampleFile: path.relative(o.outDir, samplePath), sampleStatus: sampleDoc.status,
    repos: rows,
  };
  fs.writeFileSync(path.join(o.outDir, name), `${JSON.stringify(doc, null, 2)}\n`);
  const bad = rows.filter((r) => r.status !== 'scanned');
  for (const r of rows) for (const n of r.notChecked || []) console.log(`NOT CHECKED ${r.id}: ${n}`);
  console.log(`Wrote ${path.join(o.outDir, name)}: ${rows.length - bad.length}/${rows.length} repositories scanned (sample ${sampleDoc.status}: ${sampleDoc.sampled.length}/${sampleDoc.totalFindings} findings)`);
  return bad.length ? 1 : 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (err) { // error-ok: printed, exit 2
    process.stderr.write(`holdout-scan: ${err.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { parseArgs, select, packIds, countUnparsedFiles, extractBlockingFindings, buildHoldoutSample, main };
