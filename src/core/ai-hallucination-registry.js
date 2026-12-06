'use strict';

/**
 * Package helpers and guarded npm registry checks for `aiHallucination` (GT-S.10).
 * Every outbound request goes through `src/core/guarded-fetch.js` (SSRF-safe on every
 * redirect hop, strict timeout, fail-closed). Offline/disabled runs send 0 requests
 * and report explicit `not_checked` status with reason.
 */

const fs = require('fs');
const path = require('path');
const { guardedFetch } = require('./guarded-fetch');
const { isOffline } = require('./offline');

const DEFAULT_REGISTRY_BASE = 'https://registry.npmjs.org';
const DEFAULT_MAX_PACKAGES = 50; const DEFAULT_CONCURRENCY = 4; const DEFAULT_TIMEOUT_MS = 5000;
const YOUNG_PACKAGE_DAYS = 30; const RECENT_MAINTAINER_DAYS = 30; const DAY_MS = 86400000;
const PKG_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const PATH_ALIAS_PREFIXES = ['@components/', '@utils/', '@hooks/', '@store/', '@types/', '@assets/', '@pages/', '@layouts/', '@lib/'];
const PROVIDED_BY = [['@docusaurus/', '@docusaurus/core']];
const BUILT_IN_MODULES = new Set(
  'assert assert/strict async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns dns/promises domain events fs fs/promises http http2 https inspector inspector/promises module net os path path/posix path/win32 perf_hooks process punycode querystring readline readline/promises repl sea sqlite stream stream/consumers stream/promises stream/web string_decoder sys test test/reporters timers timers/promises tls trace_events tty url util util/types v8 vm wasi worker_threads zlib bun bun:sqlite bun:ffi bun:test deno next/server next/navigation next/headers next/image next/link next/font/google react react/jsx-runtime react-dom react-dom/client react-dom/server $env/static/public $app/environment $app/stores vscode'.split(' '),
);

const isPathAlias = (spec) => PATH_ALIAS_PREFIXES.some((p) => spec.startsWith(p));
const stripNodePrefix = (spec) => (spec.startsWith('node:') ? spec.slice(5) : spec);
const barePackage = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
const typesPackage = (pkg) => (pkg.startsWith('@') ? `@types/${pkg.slice(1).replace('/', '__')}` : `@types/${pkg}`);
const providedBy = (spec, knownDeps) => PROVIDED_BY.some(([p, prov]) => spec.startsWith(p) && knownDeps.has(prov));
const hasSegment = (rel, name) => typeof rel === 'string' && rel.split(/[\\/]+/).includes(name);

function readPkgDeps(pkgPath) {
  let raw;
  try { raw = fs.readFileSync(pkgPath, 'utf-8'); } catch (err) { return err ? null : null; }
  const names = new Set();
  try {
    const pkg = JSON.parse(raw);
    for (const f of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const key of Object.keys(pkg[f] || {})) names.add(key);
    }
    if (typeof pkg.name === 'string' && pkg.name) names.add(pkg.name);
  } catch (err) { return err ? null : null; }
  return names;
}
function readOpt(config, key) {
  if (!config) return undefined;
  if (config[key] !== undefined) return config[key];
  if (typeof config.get === 'function') { const v = config.get(key); if (v !== undefined) return v; }
  return config._runnerOptions ? config._runnerOptions[key] : undefined;
}

function resolveRegistryMode(config, env = process.env, { hosted = false } = {}) {
  if (isOffline(env) || readOpt(config, 'offline') === true || readOpt(config, 'airgap') === true) {
    return { enabled: false, offline: true, reason: 'offline / air-gapped — npm registry existence check not run' };
  }
  if (readOpt(config, 'registryCheck') === false || readOpt(config, 'checkRegistry') === false) {
    return { enabled: false, offline: false, reason: 'registry check disabled by configuration — npm registry existence check not run' };
  }
  const injected = typeof readOpt(config, 'registryFetch') === 'function';
  const cfgOn = readOpt(config, 'checkRegistry') === true || readOpt(config, 'registryCheck') === true;
  const envOn = ['1', 'true'].includes(String(env.GATETEST_REGISTRY_CHECK || '').toLowerCase());
  if (!injected && !cfgOn && !envOn) {
    return { enabled: false, offline: false, reason: 'registry check disabled (set GATETEST_REGISTRY_CHECK=1 or config.checkRegistry=true to query npm registry)' };
  }
  if (hosted && !injected && !cfgOn) {
    return { enabled: false, offline: false, reason: 'hosted mode — npm registry lookup disabled by default' };
  }
  return { enabled: true, offline: false, reason: null };
}

const isValidRegistryPackage = (pkg) => typeof pkg === 'string' && pkg.length > 0 && pkg.length <= 214
  && !isPathAlias(pkg) && !BUILT_IN_MODULES.has(stripNodePrefix(pkg)) && PKG_NAME_RE.test(pkg);

const registryUrlFor = (pkg, baseUrl = DEFAULT_REGISTRY_BASE) =>
  `${String(baseUrl || DEFAULT_REGISTRY_BASE).replace(/\/+$/, '')}/${encodeURIComponent(pkg).replace(/^%40/, '@')}`;

const npmUserName = (verObj) => {
  const raw = verObj && verObj._npmUser && typeof verObj._npmUser.name === 'string' ? verObj._npmUser.name.trim() : '';
  return raw ? raw.toLowerCase() : null;
};

function maintainerNames(list) {
  const names = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const raw = typeof item === 'string' ? item : item && typeof item.name === 'string' ? item.name : '';
    if (raw.trim()) names.add(raw.trim().toLowerCase());
  }
  return names;
}

/** Evaluate parsed npm registry metadata for young-package and recent-maintainer-change risks. */
function evaluatePackument(pkg, doc, nowMs) {
  const time = doc && doc.time && typeof doc.time === 'object' ? doc.time : {};
  const createdMs = typeof time.created === 'string' ? Date.parse(time.created) : NaN;
  if (Number.isFinite(createdMs) && nowMs - createdMs < YOUNG_PACKAGE_DAYS * DAY_MS) {
    const ageDays = Math.max(0, Math.floor((nowMs - createdMs) / DAY_MS));
    return [{
      kind: 'new-package', ageDays,
      message: `Package \`${pkg}\` was first published ${ageDays} day(s) ago (< ${YOUNG_PACKAGE_DAYS} days) — elevated slopsquatting risk`,
      fix: `Verify \`${pkg}\` provenance, maintainer identity, and repository before adopting a newly published package.`,
    }];
  }
  const latestVer = doc && doc['dist-tags'] && typeof doc['dist-tags'].latest === 'string' ? doc['dist-tags'].latest : null;
  const latestRaw = (latestVer && time[latestVer]) || time.modified;
  const latestMs = typeof latestRaw === 'string' ? Date.parse(latestRaw) : NaN;
  if (!Number.isFinite(latestMs) || nowMs - latestMs >= RECENT_MAINTAINER_DAYS * DAY_MS) return [];

  const versions = doc && doc.versions && typeof doc.versions === 'object' ? doc.versions : {};
  const latestObj = latestVer && versions[latestVer] ? versions[latestVer] : null;
  const latestPub = npmUserName(latestObj);
  const prior = Object.keys(versions).filter((v) => v !== latestVer)
    .map((ver) => ({ ver, ts: typeof time[ver] === 'string' ? Date.parse(time[ver]) : NaN }))
    .filter((e) => !Number.isFinite(e.ts) || e.ts < latestMs)
    .sort((a, b) => (Number.isFinite(a.ts) ? a.ts : 0) - (Number.isFinite(b.ts) ? b.ts : 0));
  if (prior.length === 0) return [];

  const priorUsers = new Set(prior.map(({ ver }) => npmUserName(versions[ver])).filter(Boolean));
  const earliestMaint = maintainerNames(versions[prior[0].ver] && versions[prior[0].ver].maintainers);
  const latestMaint = maintainerNames((latestObj && latestObj.maintainers) || (doc && doc.maintainers));
  const daysAgo = Math.max(0, Math.floor((nowMs - latestMs) / DAY_MS));

  let changedBy = null; let previous = null;
  if (latestPub && priorUsers.size > 0 && !priorUsers.has(latestPub)) {
    changedBy = latestPub; previous = [...priorUsers].slice(0, 3).join(', ');
  } else if (priorUsers.size === 0 && earliestMaint.size > 0) {
    if (latestPub && !earliestMaint.has(latestPub)) { changedBy = latestPub; previous = [...earliestMaint].slice(0, 3).join(', '); }
    else if (latestMaint.size > 0 && ![...earliestMaint].some((m) => latestMaint.has(m))) {
      changedBy = [...latestMaint].slice(0, 3).join(', '); previous = [...earliestMaint].slice(0, 3).join(', ');
    }
  }
  return changedBy ? [{
    kind: 'recent-maintainer', daysAgo, latestVer,
    message: `Package \`${pkg}\` (${latestVer || 'latest'}) was published ${daysAgo} day(s) ago by new maintainer \`${changedBy}\` (previously: ${previous}) — review for account takeover`,
    fix: `Audit the latest release of \`${pkg}\` and confirm the maintainer transition is legitimate before updating.`,
  }] : [];
}

async function queryRegistryPackage(pkg, opts = {}) {
  const url = registryUrlFor(pkg, opts.registryUrl);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const fetchOpts = {
    allowPrivateNetwork: false,
    ...(typeof opts.fetchImpl === 'function' ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.dnsAdapter ? { dnsAdapter: opts.dnsAdapter } : {}),
    ...(typeof opts.validate === 'function' ? { validate: opts.validate } : {}),
  };
  let response;
  try {
    ({ response } = await guardedFetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json', 'User-Agent': 'gatetest-registry-check' },
      signal: AbortSignal.timeout(timeoutMs),
    }, fetchOpts));
  } catch (err) {
    const reason = err && err.name === 'GuardedFetchError'
      ? `guarded fetch refused request (${err.reason})` : (err && err.message ? err.message : 'network error');
    return { pkg, status: 'not_checked', reason, blocked: Boolean(err && err.blocked) };
  }
  if (response.status === 404) {
    return {
      pkg, status: 'checked',
      findings: [{ kind: 'missing',
        message: `Package \`${pkg}\` does not exist on the npm registry (HTTP 404) — possible AI hallucination or slopsquatting target`,
        fix: `Verify \`${pkg}\` or remove it if hallucinated; for private packages configure a private registry or add \`// hallucination-ok\`.` }],
    };
  }
  if (response.status !== 200) return { pkg, status: 'not_checked', reason: `npm registry returned HTTP ${response.status}` };
  let doc;
  try { doc = await response.json(); } catch (err) {
    return { pkg, status: 'not_checked', reason: `invalid npm registry JSON (${err && err.message ? err.message : 'parse error'})` };
  }
  if (!doc || typeof doc !== 'object') return { pkg, status: 'not_checked', reason: 'npm registry returned empty metadata' };
  return { pkg, status: 'checked', findings: evaluatePackument(pkg, doc, opts.nowMs) };
}

async function checkPackagesInRegistry(candidates, config, options = {}) {
  const mode = resolveRegistryMode(config, options.env, { hosted: options.hosted === true });
  if (!mode.enabled) return { status: 'not_checked', reason: mode.reason, checkedCount: 0, findings: [], notCheckedPackages: [] };

  const seen = new Map();
  for (const item of candidates || []) {
    const entry = typeof item === 'string' ? { pkg: item, file: 'package.json', line: 1 } : item;
    if (entry && isValidRegistryPackage(entry.pkg) && !seen.has(entry.pkg)) seen.set(entry.pkg, entry);
  }
  const all = [...seen.values()];
  const cfgCap = readOpt(config, 'registryMaxPackages');
  const cap = Number.isInteger(cfgCap) && cfgCap > 0 ? cfgCap : DEFAULT_MAX_PACKAGES;
  const toQuery = all.slice(0, cap);
  const notCheckedPackages = all.slice(cap).map((e) => ({ pkg: e.pkg, reason: `exceeded ${cap}-package registry cap` }));
  const cfgNow = readOpt(config, 'registryNowMs');
  const queryOpts = {
    nowMs: Number.isFinite(cfgNow) ? cfgNow : (Number.isFinite(options.nowMs) ? options.nowMs : Date.now()),
    registryUrl: readOpt(config, 'registryUrl') || DEFAULT_REGISTRY_BASE,
    timeoutMs: readOpt(config, 'registryTimeoutMs') || DEFAULT_TIMEOUT_MS,
    fetchImpl: readOpt(config, 'registryFetch') || options.fetchImpl,
    dnsAdapter: readOpt(config, 'registryDnsAdapter') || options.dnsAdapter,
    validate: readOpt(config, 'registryValidate') || options.validate,
  };
  const concurrency = Math.max(1, Math.min(8, Number(readOpt(config, 'registryConcurrency')) || DEFAULT_CONCURRENCY));
  const findings = []; let checkedCount = 0; let cursor = 0;
  const worker = async () => {
    while (cursor < toQuery.length) {
      const entry = toQuery[cursor++];
      const res = await queryRegistryPackage(entry.pkg, queryOpts);
      if (res.status === 'checked') {
        checkedCount++;
        for (const f of res.findings) findings.push({ ...f, pkg: entry.pkg, file: entry.file, line: entry.line });
      } else notCheckedPackages.push({ pkg: entry.pkg, reason: res.reason, ...(res.blocked ? { blocked: true } : {}) });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, toQuery.length) }, worker));
  return {
    status: notCheckedPackages.length > 0 ? 'partial_not_checked' : 'checked',
    reason: notCheckedPackages.length > 0 ? `${notCheckedPackages.length} package(s) could not be verified on npm registry` : null,
    checkedCount, findings, notCheckedPackages,
  };
}

function recordRegistryCheck(result, report, makeAutoFix, projectRoot) {
  for (const f of report.findings) {
    const checkName = f.kind === 'missing' ? `ai-hallucination:registry-missing:${f.pkg}`
      : f.kind === 'new-package' ? `ai-hallucination:registry-new-package:${f.pkg}`
        : `ai-hallucination:registry-recent-maintainer:${f.pkg}`;
    const ruleId = f.kind === 'missing' ? 'ai-hallucination:registry-missing'
      : f.kind === 'new-package' ? 'ai-hallucination:registry-new-package' : 'ai-hallucination:registry-recent-maintainer';
    const fullPath = f.file && projectRoot ? path.join(projectRoot, f.file) : f.file;
    result.addCheck(checkName, false, {
      severity: 'warning', message: f.message, file: f.file, line: f.line, fix: f.fix,
      autoFix: makeAutoFix(fullPath, ruleId, f.message, f.line, f.fix),
    });
  }
  const hasPartial = report.notCheckedPackages.length > 0;
  if (report.status === 'not_checked' || hasPartial) {
    const reason = report.status === 'not_checked' ? report.reason
      : `${report.notCheckedPackages.length} package(s) could not be verified on npm registry (${report.notCheckedPackages.slice(0, 3).map((x) => `${x.pkg}: ${x.reason}`).join('; ')})`;
    result.addCheck('ai-hallucination:registry-check', true, {
      severity: 'info', notChecked: true, partial: true, reason,
      ...(hasPartial ? { checkedPackages: report.checkedCount, notCheckedPackages: report.notCheckedPackages } : {}),
      message: `npm registry existence check ${hasPartial ? 'partial ' : ''}NOT CHECKED: ${reason}`,
    });
  } else {
    result.addCheck('ai-hallucination:registry-check', true, {
      severity: 'info', evidence: true, checkedPackages: report.checkedCount,
      message: `npm registry verified ${report.checkedCount} external package(s)`,
    });
  }
  return report.findings.length;
}

module.exports = {
  DEFAULT_REGISTRY_BASE, DEFAULT_MAX_PACKAGES, YOUNG_PACKAGE_DAYS, RECENT_MAINTAINER_DAYS,
  BUILT_IN_MODULES, isPathAlias, stripNodePrefix, barePackage, typesPackage, providedBy,
  readPkgDeps, hasSegment, resolveRegistryMode, isValidRegistryPackage, registryUrlFor,
  evaluatePackument, queryRegistryPackage, checkPackagesInRegistry, recordRegistryCheck,
};
