'use strict';

/**
 * Parallel `worker_threads` AST/CFG Scanner Pool (`worker-pool.js`).
 *
 * Fans out cache-miss files across a bounded pool (`1..min(req, cpus, 8)`),
 * skips worker dispatch on SHA-256 content-hash cache hits, guarantees
 * deterministic `(file, line, ruleId)` output order, enforces per-batch
 * timeouts, and records worker failures/timeouts honestly in `notChecked`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { Worker } = require('node:worker_threads');

const { ContentHashCache, hashFileContent } = require('./content-hash-cache');
const { isSovereignCiWorkflow } = require('./worker-scan-entry');

const MAX_WORKERS = 8;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const WORKER_ENTRY_PATH = path.join(__dirname, 'worker-scan-entry.js');

const JS_TS_EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx']);
const BASH_EXTS = new Set(['.sh', '.bash']);

let cachedDefaultVersion = null;
function getDefaultEngineVersion() {
  if (!cachedDefaultVersion) {
    try { cachedDefaultVersion = String(require('../../package.json').version || '0.0.0'); }
    catch (err) { void err; cachedDefaultVersion = '0.0.0'; }
  }
  return cachedDefaultVersion;
}

function clampWorkerCount(requested, cpuCount = os.cpus().length) {
  const cpus = Math.max(1, Number(cpuCount) || 1);
  const req = Number(requested);
  const desired = Number.isFinite(req) && req >= 1 ? Math.floor(req) : cpus;
  return Math.max(1, Math.min(desired, cpus, MAX_WORKERS));
}

function inferFileKind(relPosix, baseName) {
  const base = baseName || path.basename(relPosix);
  const ext = path.extname(base).toLowerCase();
  if (JS_TS_EXTS.has(ext)) return 'js';
  if (ext === '.php') return 'php';
  if (ext === '.py') return 'python';
  if (ext === '.sql') return 'sql';
  if (BASH_EXTS.has(ext)) return 'bash';
  if (base === '.gitlab-ci.yml') return 'ci-gitlab';
  if (ext === '.yml' || ext === '.yaml') return 'ci-actions';
  return null;
}

function isContainedPath(rootReal, candidateReal) {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function normalizeFileInput(entry, rootReal) {
  if (typeof entry === 'string') {
    const absPath = path.resolve(entry);
    const rel = rootReal ? path.relative(rootReal, absPath).split(path.sep).join('/') : path.basename(absPath);
    return { rel, absPath, kind: inferFileKind(rel, path.basename(absPath)) };
  }
  if (!entry || typeof entry !== 'object') return null;
  const absPath = path.resolve(entry.absPath || entry.full || entry.path || '');
  const rel = String(entry.rel || (rootReal ? path.relative(rootReal, absPath) : path.basename(absPath)))
    .split(path.sep).join('/');
  return { rel, absPath, kind: entry.kind || inferFileKind(rel, path.basename(absPath)) };
}

function readBufferAtomic(absPath, rel, maxBytes, rootReal) {
  if (rootReal) {
    try {
      if (!isContainedPath(rootReal, fs.realpathSync(path.dirname(absPath)))) {
        return { ok: false, notChecked: { path: rel, reason: 'path escapes target directory root' } };
      }
    } catch (err) {
      return { ok: false, notChecked: { path: rel, reason: `parent resolution failed: ${err.code || err.message}` } };
    }
  }
  let fd;
  try { fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    return { ok: false, notChecked: { path: rel, reason: code === 'ELOOP' ? 'symlink rejected (O_NOFOLLOW)' : `open failed: ${code}` } };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, notChecked: { path: rel, reason: 'target is not a regular file' } };
    if (stat.size > maxBytes) return { ok: false, notChecked: { path: rel, reason: `exceeds ${maxBytes} byte scan cap (${stat.size} bytes)` } };
    return { ok: true, buffer: fs.readFileSync(fd), size: stat.size };
  } catch (err) {
    return { ok: false, notChecked: { path: rel, reason: `read failed: ${err.code || err.message}` } };
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
}

function buildBalancedChunks(jobs, workerCount) {
  const buckets = Array.from({ length: workerCount }, () => ({ load: 0, jobs: [] }));
  const sorted = [...jobs].sort((a, b) => (b.size - a.size) || a.rel.localeCompare(b.rel));
  for (const job of sorted) {
    let best = buckets[0];
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].load < best.load) best = buckets[i];
    }
    best.jobs.push({ rel: job.rel, absPath: job.absPath, kind: job.kind, cacheKey: job.cacheKey });
    best.load += Math.max(1, job.size);
  }
  return buckets.filter((b) => b.jobs.length > 0).map((b) => b.jobs);
}

const sortFindings = (list) => list.sort((a, b) => (
  String(a.file || '').localeCompare(String(b.file || ''))
  || (Number(a.line) || 0) - (Number(b.line) || 0)
  || String(a.ruleId || '').localeCompare(String(b.ruleId || ''))
  || String(a.message || '').localeCompare(String(b.message || ''))
));

const sortNotChecked = (list) => list.sort((a, b) => (
  String(a.path || '').localeCompare(String(b.path || ''))
  || String(a.reason || '').localeCompare(String(b.reason || ''))
));

const remapCached = (cached, rel) => ({
  findings: (cached.findings || []).map((f) => ({ ...f, file: rel })),
  notChecked: (cached.notChecked || []).map((nc) => ({ ...nc, path: rel })),
});

function dispatchWorkerBatch(jobs, batchId, { maxBytes, timeoutMs, workerEntry = WORKER_ENTRY_PATH }) {
  return new Promise((resolve) => {
    let settled = false;
    let worker;
    const failBatch = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ worker, results: [], batchNotChecked: jobs.map((j) => ({ path: j.rel, reason })) });
    };
    const timer = setTimeout(() => {
      failBatch(`worker batch ${batchId} timed out after ${timeoutMs}ms`);
      if (worker) worker.terminate().catch(() => {});
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try { worker = new Worker(workerEntry); } catch (err) {
      failBatch(`worker spawn failed: ${err.message}`);
      return;
    }
    worker.once('message', (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ worker, results: msg && Array.isArray(msg.results) ? msg.results : [], batchNotChecked: [] });
    });
    worker.once('error', (err) => failBatch(`worker error: ${err.message}`));
    worker.once('exit', (code) => { if (!settled) failBatch(`worker exited unexpectedly with code ${code}`); });
    worker.postMessage({ batchId, maxBytes, jobs });
  });
}

async function runParallelAstScan(options = {}) {
  const startedAt = performance.now();
  const files = Array.isArray(options.files) ? options.files : [];
  const engineVersion = String(options.engineVersion || getDefaultEngineVersion());
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
    ? Math.floor(Number(options.timeoutMs)) : DEFAULT_TIMEOUT_MS;
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Math.floor(Number(options.maxBytes)) : DEFAULT_MAX_BYTES;
  const workerEntry = options.workerEntry || WORKER_ENTRY_PATH;
  const boundedWorkers = clampWorkerCount(options.workers);

  let rootReal = null;
  if (options.rootDir && typeof options.rootDir === 'string') {
    try { rootReal = fs.realpathSync(path.resolve(options.rootDir)); } catch (err) {
      return {
        findings: [],
        notChecked: [{ path: options.rootDir, reason: `cannot access rootDir: ${err.code || err.message}` }],
        stats: { totalFiles: files.length, cacheHits: 0, cacheMisses: 0, workersUsed: 0, durationMs: performance.now() - startedAt },
      };
    }
  }

  const cache = new ContentHashCache();
  const cacheLoaded = options.cachePath ? cache.load(options.cachePath).loaded : false;
  const findings = [];
  const notChecked = [];
  const missJobs = [];
  const pendingByKey = new Map();
  let cacheHits = 0;
  let cacheMisses = 0;

  for (const rawEntry of files) {
    const entry = normalizeFileInput(rawEntry, rootReal);
    if (!entry || !entry.kind) continue;
    const readRes = readBufferAtomic(entry.absPath, entry.rel, maxBytes, rootReal);
    if (!readRes.ok) { notChecked.push(readRes.notChecked); continue; }

    const proverKey = (entry.kind === 'ci-actions' || entry.kind === 'ci-gitlab')
      ? `${entry.kind}:${isSovereignCiWorkflow(entry.rel, readRes.buffer.toString('utf8')) ? 'sovereign' : 'other'}`
      : entry.kind;
    const cacheKey = hashFileContent(engineVersion, proverKey, readRes.buffer);
    const cached = cache.get(cacheKey);
    if (cached) {
      cacheHits += 1;
      const remapped = remapCached(cached, entry.rel);
      findings.push(...remapped.findings);
      notChecked.push(...remapped.notChecked);
      continue;
    }
    if (pendingByKey.has(cacheKey)) { cacheHits += 1; pendingByKey.get(cacheKey).push(entry.rel); continue; }
    cacheMisses += 1;
    pendingByKey.set(cacheKey, []);
    missJobs.push({ rel: entry.rel, absPath: entry.absPath, kind: entry.kind, cacheKey, size: readRes.size });
  }

  let workersUsed = 0;
  const activeWorkers = [];
  let cacheDirty = false;
  try {
    if (missJobs.length > 0) {
      const chunks = buildBalancedChunks(missJobs, Math.min(boundedWorkers, missJobs.length));
      workersUsed = chunks.length;
      const batches = await Promise.all(
        chunks.map((chunk, idx) => dispatchWorkerBatch(chunk, idx, { maxBytes, timeoutMs, workerEntry })),
      );
      for (const batch of batches) {
        if (batch.worker) activeWorkers.push(batch.worker);
        if (batch.batchNotChecked.length > 0) notChecked.push(...batch.batchNotChecked);
        for (const item of batch.results) {
          findings.push(...(item.findings || []));
          notChecked.push(...(item.notChecked || []));
          if (item.cacheKey) {
            const val = { findings: item.findings || [], notChecked: item.notChecked || [] };
            cache.set(item.cacheKey, val);
            cacheDirty = true;
            for (const dupRel of pendingByKey.get(item.cacheKey) || []) {
              const remapped = remapCached(val, dupRel);
              findings.push(...remapped.findings);
              notChecked.push(...remapped.notChecked);
            }
          }
        }
      }
    }
  } finally {
    await Promise.allSettled(activeWorkers.map((w) => w.terminate()));
  }

  if (options.cachePath && (cacheDirty || !cacheLoaded)) {
    try { cache.save(options.cachePath); } catch (err) {
      notChecked.push({ path: options.cachePath, reason: `cache save failed: ${err.code || err.message}` });
    }
  }

  sortFindings(findings);
  sortNotChecked(notChecked);
  return {
    findings,
    notChecked,
    stats: {
      totalFiles: files.length,
      cacheHits,
      cacheMisses,
      workersUsed,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    },
  };
}

module.exports = { runParallelAstScan, clampWorkerCount, inferFileKind, MAX_WORKERS, DEFAULT_TIMEOUT_MS };
