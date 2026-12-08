'use strict';
/**
 * ADR-010 Stage 2 isolated hosted scan runner (GT-F.115).
 * Runs inside `gatetest-scanjob` (`scan-worker-child.js`) with zero DB imports,
 * zero platform secrets, zero ambient env reads, and `hosted: true` enforcement.
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { unsafeRemoteReason, unsafeArchiveEntryReason, checkTreeSafe } = require('./scan-git-hardening');
const { validateScanResult, LIMITS } = require('./scan-result-schema');
const { parseHostedRepoUrl } = require('./repo-url');
const { fetchPublicRepoSnapshot, fetchGluecronArchiveSnapshot: fetchMerjaxArchiveSnapshot, fetchPublicGitlabSnapshot, isValidGitlabProjectPath } = require('./repo-snapshot'); // retired-ok: compatibility export name
const { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_LOCKFILE_BYTES, isLockfilePath } = require('./snapshot-limits');
const { looksBinary } = require('./tar-stream-parse');
const { getHostedScanBudgetMs, HOSTED_LOAD_ALLOWANCE_MS } = require('./hosted-budget');
const { tierExcludedModules } = require('./tier-exclusions');
const { licensedModulesForTier, entitlementMeta } = require('./licensed-entitlement');
const { loadSuites } = require('./module-suites');
const { runFullEngine, MAX_WORKSPACE_BYTES, hasGitSegment } = require('./cli-engine-runner');
const { isPrivateOrReservedIp, isMetadataHost, literalHostBlockReason } = require('../../../src/core/ssrf-guard');

const MAX_SCAN_FILES = 4000;
const QUICK_MODULES = Object.freeze(['syntax', 'dependencies', 'secrets', 'codeQuality']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_OR_META = /[\x00-\x1f\x7f;&|$`<>]/;
const EXPLICIT_PORT_RE = /^https:\/\/[^/?#]+:\d+/i;
const REF_RE = /^[A-Za-z0-9._/@+-]{1,256}$/;
const LOCAL_HOST_RE = /(^|\.)(localhost|local|internal)$/i;
const TIER_SPECS = Object.freeze({
  quick: { tier: 'quick', suite: 'quick' },
  deterministic: { tier: 'deterministic', suite: 'full' },
  full: { tier: 'full', suite: 'full' },
  scan_fix: { tier: 'scan_fix', suite: 'full' },
  'scan+fix': { tier: 'scan_fix', suite: 'full' },
  'scan-fix': { tier: 'scan_fix', suite: 'full' },
  nuclear: { tier: 'nuclear', suite: 'nuclear' },
  forensic: { tier: 'nuclear', suite: 'nuclear' },
});

function runnerError(code, message) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  err.runnerError = true;
  return err;
}

const clipText = (v, max = LIMITS.maxString) => { const s = String(v ?? ''); return s.length <= max ? s : s.slice(0, max); };
const safeInt = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

function parseRunnerTier(rawTier) {
  if (typeof rawTier !== 'string' || !rawTier.trim()) return { ok: false, error: 'tier must be a non-empty string' };
  const key = rawTier.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(TIER_SPECS, key)) return { ok: false, error: `unknown scan tier "${clipText(rawTier, 64)}"` };
  const spec = TIER_SPECS[key];
  return { ok: true, tier: spec.tier, suite: spec.suite, budgetMs: getHostedScanBudgetMs(spec.tier) };
}

function parseRunnerTarget(repoUrl) {
  if (typeof repoUrl !== 'string' || !repoUrl.trim() || repoUrl.trim() !== repoUrl) return { ok: false, error: 'repoUrl must be a trimmed non-empty string' };
  if (CONTROL_OR_META.test(repoUrl) || /\s/.test(repoUrl)) return { ok: false, error: 'repoUrl contains forbidden control, whitespace, or shell characters' };
  const remoteReason = unsafeRemoteReason(repoUrl);
  if (remoteReason) return { ok: false, error: remoteReason };
  let parsed;
  try { parsed = new URL(repoUrl); } catch { return { ok: false, error: 'repoUrl is not a valid URL' }; }
  if (parsed.port || EXPLICIT_PORT_RE.test(repoUrl) || parsed.search || parsed.hash) return { ok: false, error: 'repoUrl must not include port, query, or fragment' };
  const hostLower = parsed.hostname.toLowerCase();
  const bareHost = hostLower.replace(/^\[|\]$/g, '');
  if (isMetadataHost(bareHost) || LOCAL_HOST_RE.test(bareHost) || literalHostBlockReason(hostLower)) return { ok: false, error: `refused private or internal host "${hostLower}"` };
  if (net.isIP(bareHost)) return { ok: false, error: isPrivateOrReservedIp(bareHost) ? `refused private or reserved IP "${bareHost}"` : 'raw IP repository URLs are refused' };
  const hosted = parseHostedRepoUrl(repoUrl);
  if (hosted) {
    const canonical = hosted.host === 'github' ? 'github.com' : hostLower.replace(/^www\./, '');
    const origin = `https://${canonical}`;
    return { ok: true, host: hosted.host, owner: hosted.owner, repo: hosted.repo, origin, url: `${origin}/${hosted.owner}/${hosted.repo}` };
  }
  if (hostLower === 'gitlab.com' || hostLower === 'www.gitlab.com') {
    const segs = parsed.pathname.split('/').filter(Boolean);
    if (segs.length >= 2) {
      segs[segs.length - 1] = segs[segs.length - 1].replace(/\.git$/i, '');
      const projectPath = segs.join('/');
      if (isValidGitlabProjectPath(projectPath)) {
        return { ok: true, host: 'gitlab', owner: segs[0], repo: segs[segs.length - 1], projectPath, origin: 'https://gitlab.com', url: `https://gitlab.com/${projectPath}` };
      }
    }
    return { ok: false, error: 'invalid GitLab repository path' };
  }
  return { ok: false, error: `unsupported repository host "${hostLower}"` };
}

function validateWorkdir(workdir) {
  if (typeof workdir !== 'string' || !workdir || workdir.length > 1024) return { ok: false, error: 'workdir must be a non-empty path string' };
  if (CONTROL_OR_META.test(workdir) || !path.isAbsolute(workdir)) return { ok: false, error: 'workdir must be a clean absolute path' };
  if (workdir.split(/[\\/]+/).includes('..')) return { ok: false, error: 'workdir must not contain parent-directory traversal segments' };
  let realWorkdir;
  try {
    realWorkdir = fs.realpathSync(workdir);
    if (!fs.statSync(realWorkdir).isDirectory()) return { ok: false, error: 'workdir is not a directory' };
  } catch { return { ok: false, error: 'workdir does not exist or cannot be resolved' }; }
  if (realWorkdir === path.parse(realWorkdir).root) return { ok: false, error: 'workdir must not be the filesystem root' };
  return { ok: true, realWorkdir };
}

function validateRef(raw, label) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string' || !REF_RE.test(raw) || raw.startsWith('-') || raw.includes('..')) return { ok: false, error: `${label} contains invalid ref characters` };
  return { ok: true, value: raw };
}

function sanitizeFree(value, depth = 0) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return clipText(value, LIMITS.maxString);
  if (depth >= LIMITS.maxDepth || typeof value !== 'object') return null;
  if (Array.isArray(value)) return value.slice(0, LIMITS.maxArray).map((x) => sanitizeFree(x, depth + 1));
  const out = {};
  let kept = 0;
  for (const k of Object.keys(value)) {
    if (kept >= LIMITS.maxKeys) break;
    if (FORBIDDEN_KEYS.has(k) || value[k] === undefined) continue;
    out[k] = sanitizeFree(value[k], depth + 1);
    kept += 1;
  }
  return out;
}

function sanitizeModule(mod) {
  const out = {
    name: clipText(mod && mod.name ? mod.name : 'unknown', 200),
    status: clipText(mod && mod.status ? mod.status : 'skipped', 40),
    checks: safeInt(mod && mod.checks),
    issues: safeInt(mod && mod.issues),
    duration: typeof (mod && mod.duration) === 'number' && Number.isFinite(mod.duration) && mod.duration >= 0 ? mod.duration : 0,
  };
  if (Array.isArray(mod && mod.details)) out.details = mod.details.slice(0, LIMITS.maxArray).map((d) => clipText(d, LIMITS.maxString));
  for (const k of ['skipped', 'skipReason', 'crashed']) if (typeof (mod && mod[k]) === 'string') out[k] = clipText(mod[k], LIMITS.maxString);
  for (const k of ['costUsd', 'tokensIn', 'tokensOut', 'budgetSeconds']) if (typeof (mod && mod[k]) === 'number' && Number.isFinite(mod[k])) out[k] = mod[k];
  return out;
}

function buildValidatedResult(engineResult, ctx = {}) {
  const rawMods = Array.isArray(engineResult && engineResult.modules) ? engineResult.modules : [];
  const modules = rawMods.slice(0, LIMITS.maxModules).map(sanitizeModule);
  const notCheckedMods = rawMods.filter((m) => m && typeof m.notChecked === 'string' && !m.crashed)
    .slice(0, LIMITS.maxModules).map((m) => ({ name: clipText(m.name || 'unknown', 200), reason: clipText(m.notChecked, 600) }));
  const rawMeta = engineResult && typeof engineResult.engineMeta === 'object' && engineResult.engineMeta ? engineResult.engineMeta : {};
  const engineErr = typeof rawMeta.error === 'string' && rawMeta.error ? rawMeta.error : null;
  const budgetCut = modules.length === 0 && rawMeta.gateStatus === 'NOT_CHECKED';
  const failed = Boolean(engineErr && modules.length === 0) || (modules.length === 0 && !budgetCut);
  const candidate = {
    status: failed ? 'failed' : 'complete',
    modules,
    totalModules: modules.length,
    completedModules: modules.filter((m) => !m.crashed).length,
    totalIssues: safeInt(engineResult && engineResult.totalIssues),
    totalFixed: 0,
    duration: safeInt(ctx.duration !== undefined ? ctx.duration : (engineResult && engineResult.duration)),
    authSource: ctx.authSource ? clipText(ctx.authSource, 64) : null,
    filesAnalysed: safeInt(ctx.filesAnalysed),
    filesInRepo: safeInt(ctx.filesInRepo),
    coverageTruncated: Boolean(ctx.truncated),
    coverageReason: ctx.warning ? clipText(ctx.warning, LIMITS.maxString) : null,
    engine: 'cli',
    findings: sanitizeFree(Array.isArray(engineResult && engineResult.findings) ? engineResult.findings.slice(0, 500) : []),
    findingSummary: engineResult && engineResult.findingSummary ? sanitizeFree(engineResult.findingSummary) : null,
    rootCause: engineResult && engineResult.rootCause ? sanitizeFree(engineResult.rootCause) : null,
    engineMeta: sanitizeFree({
      ...rawMeta,
      ...(ctx.tier ? { tier: ctx.tier } : {}),
      ...(Array.isArray(ctx.licensedModules) ? entitlementMeta(ctx.tier || 'quick', ctx.licensedModules) : {}),
      ...(notCheckedMods.length > 0 ? { notCheckedModules: notCheckedMods } : {}),
    }),
    baseRef: ctx.baseRef ? clipText(ctx.baseRef, 256) : null,
    ...(failed ? { error: clipText(engineErr || 'scan engine produced no module results'), notChecked: true, notCheckedReason: clipText(engineErr || 'scan engine produced no module results') } : {}),
    ...(budgetCut ? { notChecked: true, notCheckedReason: 'time budget expired before any module started' } : {}),
  };
  const verdict = validateScanResult(candidate);
  if (!verdict.ok) throw runnerError('ERR_INVALID_RESULT', `schema validation failed: ${verdict.problems.slice(0, 3).join('; ')}`);
  return verdict.value;
}

function readStagedWorkdir(realWorkdir) {
  const tree = checkTreeSafe(realWorkdir);
  if (!tree.ok) throw runnerError('ERR_UNSAFE_TREE', `unsafe workdir tree: ${tree.problems.slice(0, 3).join('; ')}`);
  const fileContents = [];
  let filesInRepo = 0;
  let totalBytes = 0;
  let truncated = false;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(realWorkdir, full).split(path.sep).join('/');
      if (!rel || hasGitSegment(rel)) continue;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) { walk(full); continue; }
      if (!st.isFile()) continue;
      if (unsafeArchiveEntryReason(rel) !== null) throw runnerError('ERR_UNSAFE_TREE', `unsafe path: ${rel}`);
      filesInRepo += 1;
      if (st.size > (isLockfilePath(rel) ? DEFAULT_MAX_LOCKFILE_BYTES : DEFAULT_MAX_FILE_BYTES)) continue;
      const buf = fs.readFileSync(full);
      if (looksBinary(buf)) continue;
      if (fileContents.length >= MAX_SCAN_FILES || totalBytes + buf.length > MAX_WORKSPACE_BYTES) { truncated = true; continue; }
      totalBytes += buf.length;
      fileContents.push({ path: rel, content: buf.toString('utf8') });
    }
  };
  walk(realWorkdir);
  return { fileContents, filesInRepo, truncated, authSource: 'staged', warning: truncated ? `Repository exceeded scan cap (${MAX_SCAN_FILES} files / ${MAX_WORKSPACE_BYTES} bytes); remainder not checked.` : null };
}

async function fetchRemoteSnapshot(target, { ref, token, loadDeadlineMs, fetchImpl }) {
  const snapOpts = { spool: false, maxFiles: MAX_SCAN_FILES, maxRetainedBytes: MAX_WORKSPACE_BYTES, deadlineMs: Math.max(1000, loadDeadlineMs - Date.now()), ...(typeof fetchImpl === 'function' ? { fetchImpl } : {}) };
  let snap;
  try {
    if (target.host === 'github') snap = await fetchPublicRepoSnapshot(target.owner, target.repo, ref || 'HEAD', { ...snapOpts, token: token || '' });
    else if (target.host !== 'gitlab') snap = await fetchMerjaxArchiveSnapshot(target.owner, target.repo, ref || 'HEAD', { ...snapOpts, baseUrl: target.origin, token: token || '', retry: { deadlineMs: loadDeadlineMs } });
    else snap = await fetchPublicGitlabSnapshot(target.projectPath, ref || 'main', snapOpts);
  } catch (err) {
    const raw = err && err.message ? String(err.message) : String(err);
    throw runnerError('ERR_FETCH_FAILED', clipText(token ? raw.split(token).join('[REDACTED]') : raw, 500));
  }
  const fileContents = [];
  for (const [rel, content] of snap.contents.entries()) {
    if (typeof rel !== 'string' || typeof content !== 'string' || hasGitSegment(rel) || unsafeArchiveEntryReason(rel) !== null) continue;
    fileContents.push({ path: rel, content });
  }
  return { fileContents, filesInRepo: Array.isArray(snap.paths) ? snap.paths.length : fileContents.length, truncated: Boolean(snap.truncated), warning: snap.warning || null, authSource: token ? 'token' : 'anonymous' };
}

function skipModulesForRunnerTier(tier) {
  if (tier === 'quick') {
    const suites = loadSuites();
    const quickSuite = suites && Array.isArray(suites.quick) ? suites.quick : null;
    return quickSuite ? quickSuite.filter((m) => !QUICK_MODULES.includes(m)) : [];
  }
  return tierExcludedModules(tier);
}

async function runScan(repoUrl, tier, opts = {}) {
  const started = Date.now();
  const target = parseRunnerTarget(repoUrl);
  if (!target.ok) throw runnerError('ERR_INVALID_TARGET', target.error);
  const tierSpec = parseRunnerTier(tier);
  if (!tierSpec.ok) throw runnerError('ERR_INVALID_TIER', tierSpec.error);
  const wd = validateWorkdir(opts && opts.workdir);
  if (!wd.ok) throw runnerError('ERR_INVALID_WORKDIR', wd.error);
  const refCheck = validateRef(opts && opts.ref, 'ref');
  if (!refCheck.ok) throw runnerError('ERR_INVALID_REF', refCheck.error);
  const baseRefCheck = validateRef(opts && opts.baseRef, 'baseRef');
  if (!baseRefCheck.ok) throw runnerError('ERR_INVALID_REF', baseRefCheck.error);
  const token = opts && opts.token !== undefined && opts.token !== null ? opts.token : '';
  if (typeof token !== 'string' || token.length > 4096 || /[\x00-\x1f\x7f]/.test(token)) throw runnerError('ERR_INVALID_TOKEN', 'token must be a clean single-line string');
  const maxBudgetMs = typeof opts.budgetMs === 'number' && Number.isFinite(opts.budgetMs) && opts.budgetMs > 0 ? Math.min(tierSpec.budgetMs, opts.budgetMs) : tierSpec.budgetMs;
  const loaded = fs.readdirSync(wd.realWorkdir).length > 0
    ? readStagedWorkdir(wd.realWorkdir)
    : await fetchRemoteSnapshot(target, { ref: refCheck.value, token, loadDeadlineMs: started + HOSTED_LOAD_ALLOWANCE_MS, fetchImpl: opts.fetchImpl });
  if (loaded.fileContents.length === 0) throw runnerError('ERR_EMPTY_REPO', 'no scannable text files found in repository');

  const licensedModules = licensedModulesForTier(tierSpec.tier);
  const engineParent = fs.mkdtempSync(path.join(wd.realWorkdir, '.gt-run-'));
  let engineResult;
  try {
    engineResult = await runFullEngine({
      fileContents: loaded.fileContents,
      suite: tierSpec.suite,
      skipModules: skipModulesForRunnerTier(tierSpec.tier),
      licensedModules,
      deadlineMs: Date.now() + maxBudgetMs,
      workspaceParent: engineParent,
      coverage: { truncated: loaded.truncated, filesAnalysed: loaded.fileContents.length, filesInRepo: loaded.filesInRepo, treePaths: loaded.fileContents.map((f) => f.path) },
    });
  } finally { fs.rmSync(engineParent, { recursive: true, force: true }); }
  return buildValidatedResult(engineResult, {
    tier: tierSpec.tier, baseRef: baseRefCheck.value, authSource: loaded.authSource,
    filesAnalysed: loaded.fileContents.length, filesInRepo: loaded.filesInRepo,
    truncated: loaded.truncated, warning: loaded.warning, duration: Date.now() - started, licensedModules,
  });
}

module.exports = { runScan, parseRunnerTarget, parseRunnerTier, validateWorkdir, validateRef, buildValidatedResult, sanitizeFree, QUICK_MODULES, MAX_SCAN_FILES };
