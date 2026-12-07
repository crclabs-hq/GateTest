'use strict';

const fs = require('fs');
const path = require('path');

const WORKFLOW_CANDIDATES = Object.freeze([
  '.merjax/workflows/e2e.yml',
  '.gluecron/workflows/e2e.yml', // retired-ok: compatibility workflow directory fallback
  '.github/workflows/e2e.yml',
]);
const SPEC_DIR_CANDIDATES = Object.freeze(['website/e2e', 'website/tests/e2e']);
const SPEC_SUFFIXES = Object.freeze(['.spec.ts', '.spec.tsx', '.spec.js', '.spec.jsx']);

const ENV_GAP_CATALOG = Object.freeze([
  Object.freeze({ id: 'missing-color-emoji-font', area: 'fonts', fix: 'Install a colour emoji font (fonts-noto-color-emoji) on the runner image and re-run.', needles: Object.freeze(['no colour emoji font', 'no color emoji font', 'fonts-noto-color-emoji', 'emoji font: none', 'glyph pixel checks cannot see colour', 'glyph pixel checks cannot see color']) }),
  Object.freeze({ id: 'missing-browser-binary', area: 'chromium', fix: 'Run npx playwright install chromium without --with-deps and verify headless launch.', needles: Object.freeze(["executable doesn't exist", 'playwright install chromium failed', 'chromium did not install', 'chromium did not launch', 'browsertype.launch']) }),
  Object.freeze({ id: 'web-server-unreachable', area: 'server', fix: 'Ensure the production website build starts and answers on the configured test port.', needles: Object.freeze(['err_connection_refused', 'econnrefused', 'config.webserver', 'next start never answered']) }),
  Object.freeze({ id: 'run-timeout', area: 'playwright', fix: 'Reduce shard size or raise the step timeout before interpreting queued specs.', needles: Object.freeze(['stopped by the 30-minute step timeout', 'step timeout (exit 124)']) }),
]);

const nonNegInt = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0);

function detectEnvGap(errorText, extraGaps = []) {
  const lower = String(errorText || '').toLowerCase();
  if (!lower) return null;
  const catalog = Array.isArray(extraGaps) && extraGaps.length ? [...ENV_GAP_CATALOG, ...extraGaps] : ENV_GAP_CATALOG;
  return catalog.find((g) => Array.isArray(g.needles) && g.needles.some((n) => lower.includes(String(n).toLowerCase()))) || null;
}

function firstAttemptError(test) {
  const results = Array.isArray(test && test.results) ? test.results : [];
  for (let i = results.length - 1; i >= 0; i -= 1) {
    const r = results[i] || {};
    for (const err of [r.error, ...(Array.isArray(r.errors) ? r.errors : [])]) {
      if (err && typeof err.message === 'string' && err.message.trim()) return err.message.trim();
    }
  }
  return '';
}

function extractPlaywrightFailures(report) {
  const failures = [];
  const walk = (suite, parentFile) => {
    const file = (suite && suite.file) || parentFile || 'unknown';
    for (const spec of (suite && suite.specs) || []) {
      for (const test of spec.tests || []) {
        if (test && test.status === 'unexpected') {
          failures.push({ file: spec.file || file, title: spec.title || 'unnamed test', project: test.projectName || test.projectId || 'default', error: firstAttemptError(test) });
        }
      }
    }
    for (const child of (suite && suite.suites) || []) walk(child, file);
  };
  for (const suite of report.suites || []) walk(suite, suite && suite.file);
  return failures;
}

function normalizeReport(report) {
  if (!report || typeof report !== 'object') return null;
  const explicitNotChecked = Array.isArray(report.notCheckedReasons) ? report.notCheckedReasons : [];
  if (report.stats && Array.isArray(report.suites)) {
    const s = report.stats;
    return {
      passed: nonNegInt(s.expected), failed: nonNegInt(s.unexpected), flaky: nonNegInt(s.flaky),
      skipped: nonNegInt(s.skipped), notChecked: nonNegInt(report.notChecked), durationMs: nonNegInt(s.duration),
      failures: extractPlaywrightFailures(report), files: Array.isArray(report.files) ? report.files : [], explicitNotChecked,
    };
  }
  const files = Array.isArray(report.files) ? report.files : [];
  const failures = Array.isArray(report.failures) ? [...report.failures] : [];
  for (const entry of files) {
    for (const f of Array.isArray(entry && entry.failures) ? entry.failures : []) {
      failures.push({ file: f.file || entry.file || 'unknown', title: f.title || 'unnamed test', project: f.project || 'default', error: f.error || '' });
    }
  }
  const sum = (k) => files.reduce((acc, f) => acc + nonNegInt(f && f[k]), 0);
  return {
    passed: report.passed !== undefined ? nonNegInt(report.passed) : sum('passed'),
    failed: report.failed !== undefined ? nonNegInt(report.failed) : Math.max(sum('failed'), failures.length),
    flaky: nonNegInt(report.flaky), skipped: report.skipped !== undefined ? nonNegInt(report.skipped) : sum('skipped'),
    notChecked: report.notChecked !== undefined ? nonNegInt(report.notChecked) : sum('notChecked'),
    durationMs: report.durationMs !== undefined ? nonNegInt(report.durationMs) : sum('durationMs'),
    failures, files, explicitNotChecked,
  };
}

function summarizeEnvGaps(envGapFailures) {
  const byId = new Map();
  for (const item of envGapFailures) {
    const cur = byId.get(item.envGap) || { id: item.envGap, area: item.area, fix: item.fix, count: 0, files: new Set() };
    cur.count += 1; cur.files.add(item.file); byId.set(item.envGap, cur);
  }
  return [...byId.values()].map((g) => ({ id: g.id, area: g.area, fix: g.fix, count: g.count, files: [...g.files].sort() }));
}

function buildFileBreakdown(rawFiles, realFailures, envGapFailures) {
  const names = new Set([...rawFiles.map((f) => f && f.file), ...realFailures.map((f) => f.file), ...envGapFailures.map((f) => f.file)].filter(Boolean));
  const rawByFile = new Map(rawFiles.filter((f) => f && f.file).map((f) => [f.file, f]));
  return [...names].sort().map((file) => {
    const raw = rawByFile.get(file) || {};
    const real = realFailures.filter((f) => f.file === file);
    const env = envGapFailures.filter((f) => f.file === file);
    const skipped = nonNegInt(raw.skipped);
    const notChecked = nonNegInt(raw.notChecked) + env.length;
    const passed = nonNegInt(raw.passed);
    const unattributed = Math.max(0, nonNegInt(raw.failed) - (real.length + env.length));
    const status = (real.length > 0 || unattributed > 0) ? 'BLOCKED' : (notChecked > 0 || skipped > 0 || passed === 0) ? 'NOT CHECKED' : 'PASSED';
    return { file, status, passed, failed: real.length + unattributed, envGapFailed: env.length, skipped, notChecked, durationMs: nonNegInt(raw.durationMs) };
  });
}

function classifyE2eMatrixResults(report, options = {}) {
  const norm = normalizeReport(report);
  if (!norm) {
    return {
      status: 'NOT CHECKED', honestRed: true, durationMs: 0, realFailures: [], envGapFailures: [], envGaps: [], files: [],
      counts: { passed: 0, failed: 0, realFailed: 0, envGapFailed: 0, skipped: 0, notChecked: 0, flaky: 0, total: 0 },
      reasons: ['E2E report missing or unreadable; cannot report PASSED.'],
    };
  }
  const realFailures = [];
  const envGapFailures = [];
  for (const item of norm.failures) {
    const gap = detectEnvGap(item.error, options.extraEnvGaps);
    const base = { file: item.file || 'unknown', title: item.title || 'unnamed test', project: item.project || 'default', error: String(item.error || '') };
    if (gap) envGapFailures.push({ ...base, envGap: gap.id, area: gap.area, fix: gap.fix });
    else realFailures.push(base);
  }
  const realFailed = realFailures.length + Math.max(0, norm.failed - (realFailures.length + envGapFailures.length));
  const total = norm.passed + norm.failed + norm.flaky + norm.skipped + norm.notChecked;
  const reasons = [...norm.explicitNotChecked];
  if (realFailed > 0) reasons.push(`${realFailed} product failure(s) detected in E2E matrix.`);
  if (envGapFailures.length > 0) reasons.push(`${envGapFailures.length} runner environment gap failure(s) recorded as NOT CHECKED.`);
  if (norm.notChecked > 0) reasons.push(`${norm.notChecked} test(s) explicitly marked NOT CHECKED.`);
  if (norm.skipped > 0) reasons.push(`${norm.skipped} test(s) skipped; silent skips never count as PASSED.`);
  if (total === 0) reasons.push('Zero E2E tests executed; empty run is NOT CHECKED.');
  const hasNotChecked = norm.notChecked > 0 || norm.skipped > 0 || envGapFailures.length > 0 || norm.explicitNotChecked.length > 0 || total === 0;
  const status = realFailed > 0 ? 'BLOCKED' : (hasNotChecked ? 'NOT CHECKED' : 'PASSED');
  return {
    status, honestRed: status !== 'PASSED', durationMs: norm.durationMs, realFailures, envGapFailures,
    counts: { passed: norm.passed, failed: norm.failed, realFailed, envGapFailed: envGapFailures.length, skipped: norm.skipped, notChecked: norm.notChecked + envGapFailures.length, flaky: norm.flaky, total },
    envGaps: summarizeEnvGaps(envGapFailures), files: buildFileBreakdown(norm.files, realFailures, envGapFailures), reasons,
  };
}

function normalizeDurations(fileDurationsMs) {
  const raw = Array.isArray(fileDurationsMs)
    ? fileDurationsMs.map((e) => e && [e.file, e.durationMs])
    : (fileDurationsMs && typeof fileDurationsMs === 'object' ? Object.entries(fileDurationsMs) : []);
  return raw
    .filter((p) => Array.isArray(p) && typeof p[0] === 'string' && Number.isFinite(p[1]) && p[1] >= 0)
    .map(([file, durationMs]) => ({ file, durationMs }))
    .sort((a, b) => a.durationMs - b.durationMs || a.file.localeCompare(b.file));
}

function evaluatePrSubsetGateDecision({ fileDurationsMs, prTimeBudgetMs, maxSubsetFiles, criticalSpecs = [] } = {}) {
  const timed = normalizeDurations(fileDurationsMs);
  const byFile = new Map(timed.map((e) => [e.file, e.durationMs]));
  const totalMatrixDurationMs = timed.reduce((acc, e) => acc + e.durationMs, 0);
  const allFiles = timed.map((e) => e.file).sort();
  const limit = Number.isFinite(maxSubsetFiles) && maxSubsetFiles > 0 ? Math.floor(maxSubsetFiles) : timed.length;
  const reject = (reason, missingTimingSpecs = []) => ({
    decision: 'keep-nightly-only', prGateEnabled: false, prCoverageStatus: 'NOT CHECKED', nightlyFallback: true,
    selectedFiles: [], selectedDurationMs: 0, excludedFiles: allFiles, excludedStatus: 'NOT CHECKED',
    totalMatrixDurationMs, prTimeBudgetMs: Number.isFinite(prTimeBudgetMs) ? prTimeBudgetMs : 0,
    budgetUtilizationPct: 0, missingTimingSpecs, reason,
  });
  if (timed.length === 0) return reject('No GT-0.2 per-file E2E duration measurements available.');
  if (!Number.isFinite(prTimeBudgetMs) || prTimeBudgetMs <= 0) return reject('PR time budget must be a positive duration in ms.');
  const critical = [...new Set(Array.isArray(criticalSpecs) ? criticalSpecs.filter(Boolean) : [])];
  const missingCritical = critical.filter((f) => !byFile.has(f));
  if (missingCritical.length > 0) return reject(`Missing GT-0.2 timing for critical spec(s): ${missingCritical.join(', ')}.`, missingCritical);
  const criticalMs = critical.reduce((acc, f) => acc + byFile.get(f), 0);
  if (critical.length > limit) return reject(`Critical spec count (${critical.length}) exceeds maxSubsetFiles (${limit}).`);
  if (criticalMs > prTimeBudgetMs) return reject(`Critical specs require ${criticalMs}ms, exceeding PR budget ${prTimeBudgetMs}ms.`);
  const selected = [...critical];
  const selectedSet = new Set(selected);
  let selectedDurationMs = criticalMs;
  for (const entry of timed) {
    if (!selectedSet.has(entry.file) && selected.length < limit && selectedDurationMs + entry.durationMs <= prTimeBudgetMs) {
      selected.push(entry.file); selectedSet.add(entry.file); selectedDurationMs += entry.durationMs;
    }
  }
  if (selected.length === 0) return reject(`Fastest spec (${timed[0].file}: ${timed[0].durationMs}ms) exceeds PR budget ${prTimeBudgetMs}ms.`);
  const excludedFiles = allFiles.filter((f) => !selectedSet.has(f));
  return {
    decision: 'gate-pr-subset', prGateEnabled: true, prCoverageStatus: excludedFiles.length > 0 ? 'PARTIAL_WITH_NIGHTLY' : 'FULL',
    nightlyFallback: excludedFiles.length > 0, selectedFiles: selected, selectedDurationMs,
    excludedFiles, excludedStatus: 'NOT CHECKED', totalMatrixDurationMs, prTimeBudgetMs,
    budgetUtilizationPct: Math.round((selectedDurationMs / prTimeBudgetMs) * 1000) / 10, missingTimingSpecs: [],
    reason: `Selected ${selected.length}/${timed.length} spec(s) (${selectedDurationMs}ms <= ${prTimeBudgetMs}ms); ${excludedFiles.length} file(s) remain NOT CHECKED on PR and covered nightly.`,
  };
}

function readMatrixSpecs(configText) {
  const idx = configText.indexOf('MATRIX_SPECS');
  const start = idx >= 0 ? configText.indexOf('[', idx) : -1;
  const end = start >= 0 ? configText.indexOf('];', start) : -1;
  if (start < 0 || end < 0) return [];
  return configText.slice(start + 1, end).split('\n').reduce((acc, line) => {
    const q1 = line.indexOf('"');
    const q2 = q1 >= 0 ? line.indexOf('"', q1 + 1) : -1;
    if (q1 >= 0 && q2 > q1) acc.push(line.slice(q1 + 1, q2).replace('**/', ''));
    return acc;
  }, []);
}

function safeRead(filePath, label, reasons) {
  try { return fs.readFileSync(filePath, 'utf8'); }
  catch (err) { reasons.push(`Failed reading ${label}: ${err.message}`); return ''; }
}

function auditRepoE2eMatrix(repoRoot) {
  const root = path.resolve(repoRoot || '.');
  const reasons = [];
  const relSpecDir = SPEC_DIR_CANDIDATES.find((rel) => fs.existsSync(path.join(root, rel))) || null;
  let specFiles = [];
  if (relSpecDir) {
    try { specFiles = fs.readdirSync(path.join(root, relSpecDir)).filter((n) => SPEC_SUFFIXES.some((s) => n.endsWith(s))).sort(); }
    catch (err) { reasons.push(`Failed reading ${relSpecDir}: ${err.message}`); }
  } else { reasons.push('Website E2E spec directory not found.'); }
  const configPath = path.join(root, 'website', 'playwright.config.ts');
  const matrixSpecs = fs.existsSync(configPath) ? readMatrixSpecs(safeRead(configPath, 'playwright.config.ts', reasons)) : [];
  const relWorkflow = WORKFLOW_CANDIDATES.find((rel) => fs.existsSync(path.join(root, rel))) || null;
  if (!relWorkflow) reasons.push('Nightly E2E workflow file not found.');
  const wfCode = relWorkflow ? safeRead(path.join(root, relWorkflow), relWorkflow, reasons).split('\n').filter((l) => !l.trim().startsWith('#')).join('\n') : '';
  const workflowChecks = {
    hasNightlySchedule: wfCode.includes('schedule:') && wfCode.includes('cron:'),
    hasNotCheckedLedger: wfCode.includes('not-checked.txt'),
    hasNotCheckedVerdict: wfCode.includes('NOT CHECKED') && wfCode.includes('exit 1'),
    hasEmojiFontProbe: wfCode.includes('fc-list') && wfCode.includes('emoji'),
    hasSummaryScript: wfCode.includes('e2e-summary.js'),
    blocksPrMergeGate: wfCode.includes('pull_request:'),
  };
  const nightlyHonestyChecksExist = Boolean(relWorkflow && workflowChecks.hasNightlySchedule && workflowChecks.hasNotCheckedLedger && workflowChecks.hasNotCheckedVerdict && workflowChecks.hasSummaryScript);
  if (relWorkflow && !nightlyHonestyChecksExist) reasons.push('E2E workflow is missing required NOT CHECKED honesty checks.');
  const status = (!relSpecDir || !relWorkflow || specFiles.length === 0) ? 'NOT CHECKED' : (nightlyHonestyChecksExist ? 'PASSED' : 'BLOCKED');
  return {
    status, repoRoot: root, specDir: relSpecDir, specCount: specFiles.length, specFiles,
    matrixSpecCount: matrixSpecs.length, systemSpecCount: Math.max(0, specFiles.length - matrixSpecs.length),
    workflowPath: relWorkflow, nightlyHonestyChecksExist, workflowChecks, reasons,
  };
}

module.exports = { ENV_GAP_CATALOG, detectEnvGap, classifyE2eMatrixResults, evaluatePrSubsetGateDecision, auditRepoE2eMatrix };
