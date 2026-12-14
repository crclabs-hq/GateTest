#!/usr/bin/env node
'use strict';
/**
 * GT-C.31 benchmark: install webhook -> shallow fetch -> quick scan -> first verdict
 * on 3 pinned third-party OSS repos from reliability-corpus/real-world.json.
 * Uses src/core/scan-queue-install.js (processInstallEvent), execFileSync (no shell),
 * and scripts/ops/time-to-first-verdict.js (summarize) to emit a JSON proof artifact.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { processInstallEvent, INSTALL_REASON } = require('../../src/core/scan-queue-install');
const { summarize, durationsOf, TARGET_P50_MS } = require('./time-to-first-verdict');

const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'gatetest.js');
const MANIFEST_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const DEFAULT_REPOS = Object.freeze(['express', 'flask', 'fastify']);
const SHA40_RE = /^[0-9a-f]{40}$/;
const GH_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/;
const PR_ENV_STRIP = ['GATETEST_PR_BASE', 'GATETEST_PR_HEAD', 'GITHUB_BASE_REF', 'GITHUB_EVENT_NAME'];

function parseArgs(argv = process.argv.slice(2)) {
  const opts = { repos: [...DEFAULT_REPOS], out: null, cacheDir: null, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a.startsWith('--out=')) opts.out = a.slice(6);
    else if (a === '--cache-dir' && argv[i + 1]) opts.cacheDir = argv[++i];
    else if (a.startsWith('--cache-dir=')) opts.cacheDir = a.slice(12);
    else if (a === '--repos' && argv[i + 1]) opts.repos = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--repos=')) opts.repos = a.slice(8).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--keep') opts.keep = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function selectManifestRepos(manifest, repoNames = DEFAULT_REPOS) {
  const byName = new Map((manifest && Array.isArray(manifest.repos) ? manifest.repos : []).map((r) => [r && r.name, r]));
  const seen = new Set();
  const selected = [];
  for (const name of repoNames) {
    if (seen.has(name)) continue;
    seen.add(name);
    const entry = byName.get(name);
    if (!entry) throw new Error(`Repo "${name}" not found in reliability-corpus/real-world.json`);
    const sha = typeof entry.sha === 'string' ? entry.sha.toLowerCase() : '';
    if (!SHA40_RE.test(sha)) throw new Error(`Repo "${name}" has invalid pinned SHA: ${entry.sha}`);
    const match = typeof entry.url === 'string' ? GH_URL_RE.exec(entry.url) : null;
    if (!match) throw new Error(`Repo "${name}" has invalid GitHub URL: ${entry.url}`);
    selected.push({ name: entry.name, fullName: match[1], url: entry.url, sha, maxBlocking: entry.maxBlocking ?? null });
  }
  if (selected.length < 3) throw new Error(`At least 3 distinct third-party repos required (got ${selected.length})`);
  return selected;
}

function verifyHmacSha256(rawBody, signatureHeader, secret) {
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`);
  const actual = Buffer.from(signatureHeader);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function countUnparsedFiles(doc) {
  if (!doc || typeof doc !== 'object') return 0;
  if (typeof doc.unparsedFiles === 'number' && Number.isFinite(doc.unparsedFiles)) return doc.unparsedFiles;
  if (Array.isArray(doc.unparsedFiles)) return doc.unparsedFiles.length;
  return (Array.isArray(doc.notChecked) ? doc.notChecked : []).filter((e) => e && typeof e.path === 'string' && !e.module).length;
}

function extractScanMetrics(doc, exitCode) {
  if (!doc || typeof doc !== 'object' || typeof doc.gateStatus !== 'string') return { ok: false, reason: `CLI output missing gateStatus (exit ${exitCode})` };
  const blockingTotal = doc.counts && Number.isFinite(Number(doc.counts.blocking)) ? Number(doc.counts.blocking) : null;
  if (blockingTotal === null) return { ok: false, reason: 'CLI output missing counts.blocking' };
  const unparsedFiles = countUnparsedFiles(doc);
  const crashedModules = Array.isArray(doc.notCheckedModules) ? doc.notCheckedModules.length : 0;
  const incomplete = doc.nothingChecked === true || doc.gateStatus === 'NOT_CHECKED' || doc.budgetLimited === true || Boolean(doc.interrupted);
  if (incomplete || unparsedFiles > 0 || crashedModules > 0) {
    const reason = unparsedFiles > 0 ? `${unparsedFiles} unparsed file(s) reported` : (crashedModules > 0 ? `${crashedModules} crashed module(s)` : 'scan returned NOT_CHECKED / incomplete');
    return { ok: false, verdict: doc.gateStatus, blockingTotal, unparsedFiles, crashedModules, reason };
  }
  return {
    ok: true, verdict: doc.gateStatus, passed: doc.passed === true, exitCode, blockingTotal,
    errors: Number(doc.counts.errors || 0), warnings: Number(doc.counts.warnings || 0), notes: Number(doc.counts.notes || 0),
    unparsedFiles, crashedModules,
    modulesTotal: doc.modules ? Number(doc.modules.total || 0) : 0,
    modulesPassed: doc.modules ? Number(doc.modules.passed || 0) : 0,
    cliDurationMs: typeof doc.duration === 'number' ? doc.duration : null,
  };
}

function buildInstallScanRow(repo, enqueuedRow, firstVerdictAt, metrics, timings) {
  const baseMeta = enqueuedRow && enqueuedRow.metadata ? { ...enqueuedRow.metadata } : null;
  const measured = Boolean(baseMeta && metrics && metrics.ok && typeof firstVerdictAt === 'string');
  const metadata = baseMeta ? { ...baseMeta, ...(measured ? { first_verdict_at: firstVerdictAt } : {}) } : null;
  const dur = metadata ? durationsOf({ metadata }) : null;
  return {
    name: repo.name, repository: repo.fullName, url: repo.url, sha: repo.sha,
    status: measured && dur ? 'MEASURED' : 'NOT CHECKED',
    reason: measured && dur ? null : (metrics && metrics.reason ? metrics.reason : 'incomplete install verdict'),
    verdict: metrics && metrics.verdict ? metrics.verdict : 'NOT_CHECKED',
    blockingTotal: metrics && typeof metrics.blockingTotal === 'number' ? metrics.blockingTotal : null,
    unparsedFiles: metrics && typeof metrics.unparsedFiles === 'number' ? metrics.unparsedFiles : null,
    modulesTotal: metrics && typeof metrics.modulesTotal === 'number' ? metrics.modulesTotal : null,
    timings: { intake_ms: dur ? dur.intake : null, fetch_ms: timings ? timings.fetchMs : null, scan_ms: timings ? timings.scanMs : null, total_ms: dur ? dur.total : null, cached: Boolean(timings && timings.cached) },
    metadata,
  };
}

function evaluateBenchmark(repoRows, { minRepos = 3, targetP50Ms = TARGET_P50_MS } = {}) {
  const rows = Array.isArray(repoRows) ? repoRows : [];
  const summary = summarize(rows.map((r) => ({ metadata: r && r.metadata ? r.metadata : null })));
  const incompleteRepos = rows.filter((r) => !r || r.status !== 'MEASURED').map((r) => (r ? r.name : 'unknown'));
  const complete = rows.length >= minRepos && incompleteRepos.length === 0 && summary.status === 'MEASURED' && summary.counted >= minRepos;
  const withinTarget = complete && summary.p50_ms < targetP50Ms;
  const blockingTotal = rows.reduce((acc, r) => acc + (r && typeof r.blockingTotal === 'number' ? r.blockingTotal : 0), 0);
  const unparsedFiles = rows.reduce((acc, r) => acc + (r && typeof r.unparsedFiles === 'number' ? r.unparsedFiles : 0), 0);
  const status = !complete ? 'NOT CHECKED' : (withinTarget ? 'MEASURED' : 'FAILED');
  const exitCode = status === 'MEASURED' ? 0 : (status === 'NOT CHECKED' ? 2 : 1);
  return { status, exitCode, withinTarget, incompleteRepos, blockingTotal, unparsedFiles, summary: { ...summary, targetP50_ms: targetP50Ms, withinTarget } };
}

async function runInstallIntake(repo, now = Date.now) {
  const secret = crypto.randomBytes(16).toString('hex');
  const rawBody = JSON.stringify({ action: 'created', installation: { id: 31001 }, repositories: [{ full_name: repo.fullName, private: false }] });
  const signatureHeader = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const enqueued = [];
  const queueStore = { INSTALL_REASON, enqueueScan: async (row) => { enqueued.push(row); return { duplicate: false, id: enqueued.length }; } };
  const fetchImpl = async (url) => (/\/commits\//.test(url)
    ? { status: 200, json: async () => ({ sha: repo.sha }) }
    : (/\/repos\/[^/]+\/[^/]+$/.test(url) ? { status: 200, json: async () => ({ default_branch: 'main' }) } : { status: 202, json: async () => ({}) }));
  const res = await processInstallEvent({
    rawBody, eventType: 'installation', delivery: `gt-c31-${repo.name}-${Date.now()}`, signatureHeader,
    env: { GITHUB_WEBHOOK_SECRET: secret }, sql: () => {}, queueStore, fetchImpl, baseUrl: null,
    githubApp: { getInstallationToken: async () => 'bench-install-token' }, postCommitStatus: async () => ({ ok: true }),
    verifyGitHubSignature: verifyHmacSha256, now,
  });
  if (!res || res.status !== 202 || enqueued.length !== 1) throw new Error(`Install intake failed for ${repo.name}: status=${res ? res.status : 'null'}`);
  return enqueued[0];
}

function shallowFetchRepo(repo, destDir) {
  if (fs.existsSync(path.join(destDir, '.git'))) {
    try {
      const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: destDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim().toLowerCase();
      if (head === repo.sha) return { cached: true, fetchMs: 0 };
    } catch { fs.rmSync(destDir, { recursive: true, force: true }); }
  }
  fs.mkdirSync(destDir, { recursive: true });
  const t0 = Date.now();
  const gitOpts = { cwd: destDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 };
  execFileSync('git', ['init', '-q'], gitOpts);
  execFileSync('git', ['remote', 'add', 'origin', repo.url], gitOpts);
  execFileSync('git', ['fetch', '--depth', '1', '-q', 'origin', repo.sha], gitOpts);
  execFileSync('git', ['checkout', '-q', 'FETCH_HEAD'], gitOpts);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], gitOpts).trim().toLowerCase();
  if (head !== repo.sha) throw new Error(`Pinned SHA mismatch for ${repo.name}: expected ${repo.sha}, got ${head}`);
  return { cached: false, fetchMs: Date.now() - t0 };
}

function runQuickScan(repoDir) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', NO_COLOR: '1' };
  for (const k of PR_ENV_STRIP) delete env[k];
  const args = [BIN, '--suite', 'quick', '--parallel', '--json', '--no-artifacts', '--project', repoDir];
  const t0 = Date.now();
  let stdout = '';
  let exitCode = 0;
  try {
    stdout = execFileSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    if (typeof err.status !== 'number' || !err.stdout) return { scanMs: Date.now() - t0, metrics: { ok: false, reason: `CLI execution failed: ${err.message}` } };
    stdout = String(err.stdout);
    exitCode = err.status;
  }
  const scanMs = Date.now() - t0;
  try { return { scanMs, metrics: extractScanMetrics(JSON.parse(stdout), exitCode) }; }
  catch (err) { return { scanMs, metrics: { ok: false, reason: `CLI returned invalid JSON (exit ${exitCode}): ${err.message}` } }; }
}

async function runBenchmark(opts = {}) {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const repos = selectManifestRepos(manifest, opts.repos || DEFAULT_REPOS);
  const ownTemp = !opts.cacheDir;
  const workDir = opts.cacheDir ? path.resolve(opts.cacheDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'gt-c31-bench-'));
  const engineVersion = require(path.join(ROOT, 'package.json')).version;
  const rows = [];
  try {
    for (const repo of repos) {
      let enqueuedRow = null;
      let fetchInfo = { cached: false, fetchMs: null };
      try {
        enqueuedRow = await runInstallIntake(repo, Date.now);
        fetchInfo = shallowFetchRepo(repo, path.join(workDir, repo.name));
        const { scanMs, metrics } = runQuickScan(path.join(workDir, repo.name));
        rows.push(buildInstallScanRow(repo, enqueuedRow, metrics.ok ? new Date().toISOString() : null, metrics, { ...fetchInfo, scanMs }));
      } catch (err) {
        rows.push(buildInstallScanRow(repo, enqueuedRow, null, { ok: false, reason: err && err.message ? err.message : String(err) }, { ...fetchInfo, scanMs: null }));
      }
    }
  } finally {
    if (ownTemp && !opts.keep) fs.rmSync(workDir, { recursive: true, force: true });
  }
  const evalResult = evaluateBenchmark(rows);
  const proof = {
    schema: 1, planRow: 'GT-C.31', measuredAt: new Date().toISOString(), engineVersion,
    manifest: 'reliability-corpus/real-world.json',
    command: 'GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --suite quick --parallel --json --no-artifacts --project <repoDir>',
    targetP50_ms: TARGET_P50_MS, status: evalResult.status, withinTarget: evalResult.withinTarget,
    summary: evalResult.summary, blockingTotal: evalResult.blockingTotal, unparsedFiles: evalResult.unparsedFiles,
    incompleteRepos: evalResult.incompleteRepos, repos: rows,
  };
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  }
  return { exitCode: evalResult.exitCode, proof };
}

if (require.main === module) {
  runBenchmark(parseArgs()).then(({ exitCode, proof }) => {
    process.stdout.write(`${JSON.stringify(proof, null, 2)}\n`);
    process.exit(exitCode);
  }).catch((err) => {
    process.stderr.write(`[gt-c31-benchmark] fatal: ${err && err.message ? err.message : err}\n`);
    process.exit(2);
  });
}

module.exports = { DEFAULT_REPOS, parseArgs, selectManifestRepos, countUnparsedFiles, extractScanMetrics, buildInstallScanRow, evaluateBenchmark, runBenchmark };
