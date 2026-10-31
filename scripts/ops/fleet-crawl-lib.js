'use strict';

// =============================================================================
// FLEET CRAWL — the one home for what a verdict is (Doctrine #1, #4, #6).
// =============================================================================
// Pure functions, no network, no process spawning: the driver
// (fleet-crawl-run.js), the summary writer (fleet-crawl-summary.js) and the
// escalation step (fleet-crawl-escalate.js) all import their definitions of
// "clean", "found", "not checked" and "miss" from here, and
// tests/fleet-crawl-workflow.test.js pins them with control pairs.
//
// Three states, never two:
//   clean        the check ran to completion and found nothing
//   found        the check ran and reported at least one error/warning
//   not_checked  the check did not run to completion (time-box, bad output,
//                zero pages). It NEVER wears the green tick.
//
// A "miss" is narrower than "found": the server probe got no answer at all, or
// the origin answered 5xx. A 4xx is a finding but not a miss, because a CDN
// challenge page answering a datacenter IP with 403 must not open an
// "unreachable" ticket on a platform that is up.
// =============================================================================

const fs = require('node:fs');
const path = require('node:path');

const TARGETS_PATH = path.join(__dirname, 'fleet-targets.json');
const RESULT_FILE = 'fleet-crawl-result.json';
const ARTIFACT_NAME = 'fleet-crawl-result';
const SCHEMA = 1;
const MAX_FINDINGS_KEPT = 50;
const BLOCKING_SEVERITIES = new Set(['error', 'warning']);
const MISS_PATTERN = /^(Request failed|HTTP 5\d\d)/;

function loadTargets(file = TARGETS_PATH) {
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(cfg.platforms) || cfg.platforms.length === 0) {
    throw new Error(`${file}: "platforms" must be a non-empty array`);
  }
  for (const p of cfg.platforms) {
    if (!p || typeof p.name !== 'string' || !/^https?:\/\//.test(p.url || '')) {
      throw new Error(`${file}: every platform needs a name and an http(s) url`);
    }
  }
  return cfg;
}

/** The exact argv for each engine call. One definition; the tests pin it. */
function buildInvocations(target, cfg, reportDir) {
  // The report dir isolates each crawl's report file (two crawls once shared
  // one — docs/HANDOFF.md section 8); the repro line a reader copies omits it.
  const crawlRepro = [
    '--crawl', target.url,
    '--crawl-max', String(cfg.crawlMaxPages),
    '--crawl-page-timeout', String(cfg.crawlPageTimeoutMs),
    '--json',
  ];
  return {
    probe: ['--server', target.url, '--json'],
    crawl: [...crawlRepro, '--report-dir', reportDir],
    crawlRepro,
  };
}

function commandLine(argv) {
  return `node bin/gatetest.js ${argv.join(' ')}`;
}

const notChecked = (reason, extra = {}) => ({ state: 'not_checked', miss: false, reason, findings: [], ...extra });
const pending = () => notChecked('pending: not reached yet');

function newPlatform(target) {
  return { name: target.name, url: target.url, probe: pending(), crawl: pending(), verdict: 'not_checked', miss: false };
}

/** Why a child run produced no usable document, or null when it produced one. */
function runFailure(run, label, timeoutSeconds) {
  if (run.status === 'timeout') return `${label} exceeded its ${timeoutSeconds}s time-box and was killed`;
  if (run.status === 'spawn_error') return `${label} could not start (${run.error || 'unknown error'})`;
  if (!run.doc) return `${label} printed no JSON document (exit ${run.exitCode})`;
  return null;
}

/** Server-probe JSON ({ groups: [{ name, checks: [...] }] }) to a probe verdict. */
function classifyProbe(run, timeoutSeconds) {
  const failure = runFailure(run, 'server probe', timeoutSeconds);
  if (failure) return notChecked(failure, { exitCode: run.exitCode ?? null, durationMs: run.durationMs ?? null });
  const groups = Array.isArray(run.doc.groups) ? run.doc.groups : [];
  if (groups.length === 0) return notChecked('server probe returned no check groups', { exitCode: run.exitCode });
  const findings = [];
  let miss = false;
  for (const g of groups) {
    for (const c of g.checks || []) {
      if (c.passed || !BLOCKING_SEVERITIES.has(c.severity)) continue;
      if (g.name === 'performance' && MISS_PATTERN.test(c.message || '')) miss = true;
      findings.push({ id: `server-probe:${c.name}`, severity: c.severity, message: c.message || '', url: run.doc.target });
    }
  }
  return {
    state: findings.length > 0 ? 'found' : 'clean',
    miss,
    exitCode: run.exitCode,
    durationMs: run.doc.durationMs ?? run.durationMs ?? null,
    summary: run.doc.summary || null,
    findings: findings.slice(0, MAX_FINDINGS_KEPT),
    findingsTotal: findings.length,
  };
}

/**
 * What the crawl JSON says about politeness and time, carried to the fleet result unchanged in meaning.
 * `null` is "the document did not say" (an older engine): never a quiet zero.
 */
function crawlPoliteness(doc) {
  const t = doc.timing && typeof doc.timing === 'object' ? doc.timing : null;
  const p = doc.politeness && typeof doc.politeness === 'object' ? doc.politeness : null;
  return {
    timing: t ? {
      medianTtfbMs: t.medianTtfbMs ?? null, p95TtfbMs: t.p95TtfbMs ?? null, totalCrawlMs: t.totalCrawlMs ?? null,
      pages: t.pages ?? null, http429: t.http429 ?? 0, breakdownMs: t.breakdownMs || null,
    } : null,
    http429Urls: t ? (Array.isArray(t.http429Urls) ? t.http429Urls.slice(0, 50) : []) : null,
    // Pages only: assets and links the crawl skipped are counted apart in the crawl JSON.
    robotsSkipped: p ? (p.robotsSkippedPages || 0) : null,
    sensitiveSkipped: p ? (p.sensitiveAuthSkipped || 0) : null,
    crawlDelay: p ? (p.crawlDelay || null) : null,
  };
}

/** Crawl JSON ({ pagesScanned, findings, pageChecks }) to a crawl verdict. */
function classifyCrawl(run, timeoutSeconds) {
  const failure = runFailure(run, 'crawl', timeoutSeconds);
  if (failure) return notChecked(failure, { exitCode: run.exitCode ?? null, durationMs: run.durationMs ?? null });
  const doc = run.doc;
  const pages = Number.isFinite(doc.pagesScanned) ? doc.pagesScanned : 0;
  const findings = (doc.findings || [])
    .filter((f) => BLOCKING_SEVERITIES.has(f.severity))
    .map((f) => ({ id: `crawl:${f.type}`, severity: f.severity, message: f.message || '', url: f.url || run.target }));
  if (findings.length === 0 && run.exitCode !== 0) {
    findings.push({ id: 'crawl:exit', severity: 'warning', message: `crawl exited ${run.exitCode} with no itemised finding`, url: run.target });
  }
  const base = { miss: false, exitCode: run.exitCode, durationMs: run.durationMs ?? null, pagesScanned: pages, result: doc.result || null, ...crawlPoliteness(doc) };
  if (pages === 0 && findings.length === 0) return notChecked('crawl reached 0 pages and reported nothing', base);
  return { ...base, state: findings.length > 0 ? 'found' : 'clean', findings: findings.slice(0, MAX_FINDINGS_KEPT), findingsTotal: findings.length };
}

/** found beats not_checked beats clean: a partial run never reads green. */
function combineVerdict(...checks) {
  if (checks.some((c) => c.state === 'found')) return 'found';
  if (checks.some((c) => c.state === 'not_checked')) return 'not_checked';
  return 'clean';
}

function finalizePlatform(p) {
  const c = p.crawl || {};
  return {
    ...p, verdict: combineVerdict(p.probe, p.crawl), miss: p.probe.miss === true,
    // Per platform, from its crawl: null when the crawl did not report it.
    timing: c.timing ?? null, http429Urls: c.http429Urls ?? null,
    robotsSkipped: c.robotsSkipped ?? null, sensitiveSkipped: c.sensitiveSkipped ?? null,
  };
}

/** A step cut off by its time-box leaves entries "pending"; say so, do not drop them. */
function resolvePending(result, stepOutcome) {
  const why = stepOutcome && stepOutcome !== 'success'
    ? `runner step ${stepOutcome}: cut off before this check ran (step time-box)`
    : 'the driver never reached this check';
  const platforms = result.platforms.map((p) => finalizePlatform({
    ...p,
    probe: p.probe.reason && p.probe.reason.startsWith('pending') ? notChecked(why) : p.probe,
    crawl: p.crawl.reason && p.crawl.reason.startsWith('pending') ? notChecked(why) : p.crawl,
  }));
  return { ...result, stepOutcome: stepOutcome || null, platforms };
}

/** Platform names whose probe missed in `current` AND in `previous`. */
function consecutiveMisses(current, previous) {
  const before = new Map((previous?.platforms || []).map((p) => [p.name, p]));
  return (current?.platforms || [])
    .filter((p) => p.miss === true && before.get(p.name)?.miss === true)
    .map((p) => p.name);
}

const escalationTitle = (name) => `fleet-crawl: ${name} unreachable two days running`;

module.exports = {
  TARGETS_PATH, RESULT_FILE, ARTIFACT_NAME, SCHEMA,
  loadTargets, buildInvocations, commandLine, newPlatform, classifyProbe, classifyCrawl,
  combineVerdict, finalizePlatform, crawlPoliteness, resolvePending, consecutiveMisses, escalationTitle, notChecked,
};
