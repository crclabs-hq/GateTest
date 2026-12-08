#!/usr/bin/env node
'use strict';

/**
 * ADR-026 Stage 1 deploy dry-run planner CLI (GT-F.224).
 * Read-only: ALWAYS runs `runEngineFixRescanSweep` with `GATETEST_ENGINE_RESCAN=dry`
 * and NEVER enqueues any job (`launched: 0`). Exit 0 = OK, exit 2 = NOT CHECKED.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { BUDGET_POOL, parseOpenPrHeadsResponse, fetchOpenPrHeads, fetchGithubOpenPrHeads, runEngineFixRescanSweep } = require('../../website/app/lib/engine-fix-rescan-worker');

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_PAGES = 10;
const SCALAR_FLAGS = Object.assign(Object.create(null), { '--engine-version': 'engineVersion', '--stored-rows': 'storedRows', '--prior-rescans': 'priorRescans', '--provider': 'provider', '--host-url': 'hostUrl' });

const notCheckedReport = (reason, error) => ({
  mode: 'dry', status: 'NOT_CHECKED', reason, error, engineVersion: null, eligibleCount: 0, skippedCount: 0,
  wouldLaunch: 0, launched: 0, estimatedScanBoxMinutes: 0, budgetPool: BUDGET_POOL, countsAgainstCustomerCap: false,
  notCheckedRepos: [], scheduled: [], deferredByRateLimit: [], reasons: { [reason]: 1 },
});

function parseArgs(argv) {
  const opts = { fixtures: [], repos: [], json: false, engineVersion: null, storedRows: null, priorRescans: null, provider: null, hostUrl: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') { opts.json = true; continue; }
    const val = argv[i + 1];
    const isValid = arg === '--fixture' || arg === '--repo' || Object.prototype.hasOwnProperty.call(SCALAR_FLAGS, arg);
    if (!isValid) throw new Error(`unknown argument: ${arg}`);
    if (val === undefined || val.startsWith('--')) throw new Error(`missing value for ${arg}`);
    if (arg === '--fixture') opts.fixtures.push(val);
    else if (arg === '--repo') opts.repos.push(val);
    else opts[SCALAR_FLAGS[arg]] = arg === '--provider' ? val.toLowerCase() : val;
    i += 1;
  }
  if (opts.fixtures.length > 0 && (opts.provider || opts.repos.length > 0 || opts.hostUrl !== null)) throw new Error('cannot combine --fixture with --provider, --repo, or --host-url');
  return opts;
}

function readJsonFile(filePath, label) {
  let raw;
  try { raw = fs.readFileSync(path.resolve(process.cwd(), filePath), 'utf8'); } catch (err) { throw new Error(`unreadable ${label} (${filePath}): ${err.code || err.message}`); }
  try { return JSON.parse(raw); } catch { throw new Error(`invalid JSON in ${label} (${filePath})`); }
}

function resolveEngineVersion(rawVersion) {
  let candidate = rawVersion;
  if (!candidate) {
    try { candidate = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch { throw new Error('missing --engine-version and unable to resolve git HEAD'); }
  }
  const norm = typeof candidate === 'string' ? candidate.trim().toLowerCase() : '';
  if (!FULL_SHA_RE.test(norm)) throw new Error('engine-version must be a 40-character hex SHA');
  return norm;
}

function loadFixtures(fixturePaths) {
  const byRepo = new Map();
  const completeByRepo = new Map();
  for (const fp of fixturePaths) {
    const raw = readJsonFile(fp, 'fixture');
    const items = Array.isArray(raw) ? raw : [raw && raw.contract === 'open-pr-heads.v1' && raw.example ? raw.example : raw];
    if (items.length === 0) throw new Error(`empty fixture (${fp})`);
    for (const item of items) {
      const parsed = parseOpenPrHeadsResponse(item, { httpStatus: 200 });
      if (!parsed.ok) throw new Error(`invalid open-pr-heads.v1 fixture (${fp}): ${parsed.reason}`);
      byRepo.set(parsed.repository, [...(byRepo.get(parsed.repository) || []), ...parsed.pullRequests]);
      completeByRepo.set(parsed.repository, parsed.complete === true);
    }
  }
  if (byRepo.size === 0) throw new Error('fixture contains no repositories');
  for (const [repo, done] of completeByRepo.entries()) if (!done) throw new Error(`incomplete fixture for ${repo}: next_cursor is not null`);
  return byRepo;
}

function loadStoredRows(filePath) {
  const raw = readJsonFile(filePath, 'stored-rows');
  const map = Object.create(null);
  if (Array.isArray(raw)) {
    for (const row of raw) { const id = row && (row.event_id ?? row.eventId); if (typeof id === 'string' && id.trim()) map[id.trim().toLowerCase()] = row; }
    return map;
  }
  if (!raw || typeof raw !== 'object') throw new Error('stored-rows must be a JSON object map or array');
  for (const [k, v] of Object.entries(raw)) map[k.trim().toLowerCase()] = v;
  return map;
}

function makeLiveFetcher(provider, { hostUrl, env = process.env, fetchMerjax = fetchOpenPrHeads, fetchGithub = fetchGithubOpenPrHeads } = {}) {
  if (provider !== 'merjax' && provider !== 'github') throw new Error(`unsupported --provider: ${provider}`);
  const token = provider === 'merjax' ? env.GATETEST_MERJAX_CALLBACK_SECRET : env.GITHUB_TOKEN;
  if (typeof token !== 'string' || !token.trim()) throw new Error(`missing ${provider === 'merjax' ? 'GATETEST_MERJAX_CALLBACK_SECRET' : 'GITHUB_TOKEN'} in environment`);
  const baseUrl = hostUrl || (provider === 'merjax' ? env.GATETEST_MERJAX_HOST_URL : 'https://api.github.com');
  if (provider === 'merjax' && (!baseUrl || !baseUrl.trim())) throw new Error('missing --host-url for merjax provider');
  const limitErr = () => ({ status: 'NOT_CHECKED', ok: false, reason: 'pagination_limit_exceeded', pullRequests: [] });
  return async (repo) => {
    const pullRequests = [];
    let cursor = provider === 'merjax' ? null : 1;
    let complete = false;
    for (let p = 0; p < MAX_PAGES; p += 1) {
      const pageRes = provider === 'merjax' ? await fetchMerjax({ hostUrl: baseUrl, token, repository: repo, before: cursor }) : await fetchGithub({ token, repository: repo, apiBaseUrl: baseUrl, page: cursor });
      if (!pageRes.ok) return pageRes;
      pullRequests.push(...pageRes.pullRequests);
      if (provider === 'merjax') {
        if (!pageRes.nextCursor) { complete = true; break; }
        if (cursor !== null && pageRes.nextCursor >= cursor) return limitErr();
        cursor = pageRes.nextCursor;
      } else {
        if (!pageRes.hasMore || !pageRes.nextPage) { complete = true; break; }
        if (pageRes.nextPage <= cursor) return limitErr();
        cursor = pageRes.nextPage;
      }
    }
    return complete ? { status: 'OK', ok: true, repository: repo, complete: true, pullRequests } : limitErr();
  };
}

function formatText(report) {
  const lines = [
    `ADR-026 engine-fix rescan dry-run (${report.status})`,
    `  engineVersion: ${report.engineVersion || 'n/a'} | eligible: ${report.eligibleCount} | wouldLaunch: ${report.wouldLaunch} | skipped: ${report.skippedCount} | launched: 0`,
    `  estimatedScanBoxMinutes: ${report.estimatedScanBoxMinutes} | budgetPool: ${report.budgetPool} | countsAgainstCustomerCap: false`,
  ];
  if (report.notCheckedRepos.length > 0) lines.push(`  notCheckedRepos: ${report.notCheckedRepos.map((r) => `${r.repo}:${r.reason}`).join(', ')}`);
  if (report.error) lines.push(`  error: ${report.error}`);
  return `${lines.join('\n')}\n`;
}

async function runCli(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { return { exitCode: 2, json: argv.includes('--json'), report: notCheckedReport('invalid_args', err.message) }; }
  try {
    const engineVersion = resolveEngineVersion(opts.engineVersion);
    if (opts.fixtures.length === 0 && !opts.provider) throw new Error('provide --fixture <path> or --provider merjax|github --repo <owner/name>');
    const storedRowsMap = opts.storedRows ? loadStoredRows(opts.storedRows) : undefined;
    const priorRescans = opts.priorRescans ? readJsonFile(opts.priorRescans, 'prior-rescans') : [];
    if (!Array.isArray(priorRescans)) throw new Error('prior-rescans must be a JSON array');
    let repositories;
    let fetchOpenHeads;
    if (opts.fixtures.length > 0) {
      const byRepo = loadFixtures(opts.fixtures);
      repositories = [...byRepo.keys()];
      fetchOpenHeads = async (repo) => ({ status: 'OK', ok: true, repository: repo, complete: true, pullRequests: byRepo.get(repo) || [] });
    } else {
      if (opts.repos.length === 0) throw new Error('at least one --repo <owner/name> is required with --provider');
      for (const r of opts.repos) if (!REPO_SLUG_RE.test(r)) throw new Error(`invalid --repo slug: ${r}`);
      repositories = [...new Set(opts.repos)];
      fetchOpenHeads = makeLiveFetcher(opts.provider, { hostUrl: opts.hostUrl, env });
    }
    const dryEnv = { ...env, GATETEST_ENGINE_RESCAN: 'dry' };
    delete dryEnv.GATETEST_ENGINE_FIX_RESCANS;
    const sweep = await runEngineFixRescanSweep({
      repositories, targetEngineVersion: engineVersion, env: dryEnv, fetchOpenHeads,
      lookupStoredRows: storedRowsMap ? async () => storedRowsMap : undefined, listPriorRescans: async () => priorRescans,
    });
    const hasNotChecked = sweep.notCheckedRepos.length > 0 || sweep.status === 'NOT_CHECKED';
    const report = {
      mode: 'dry', status: hasNotChecked ? 'NOT_CHECKED' : 'OK', engineVersion, eligibleCount: sweep.eligibleCount,
      skippedCount: sweep.skippedCount, wouldLaunch: sweep.wouldLaunch, launched: 0, estimatedScanBoxMinutes: sweep.estimatedScanBoxMinutes,
      budgetPool: sweep.budgetPool, countsAgainstCustomerCap: false, notCheckedRepos: sweep.notCheckedRepos,
      scheduled: sweep.scheduled, deferredByRateLimit: sweep.deferredByRateLimit, reasons: sweep.reasons,
    };
    return { exitCode: hasNotChecked ? 2 : 0, json: opts.json, report };
  } catch (err) { return { exitCode: 2, json: opts.json, report: notCheckedReport('not_checked', err.message) }; }
}

if (require.main === module) runCli().then(({ exitCode, json, report }) => { (exitCode === 0 || json ? process.stdout : process.stderr).write(json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report)); process.exitCode = exitCode; });

module.exports = { parseArgs, makeLiveFetcher, runCli };
