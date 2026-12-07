/**
 * Reliability — drift detector.
 *
 * Compares the latest suite run against a baseline (a previous run we've
 * accepted as the source of truth) and emits a structured drift report:
 *
 *   {
 *     summary: {
 *       baselineRunId, latestRunId,
 *       casesAdded, casesRemoved,
 *       newlyFailing, newlyPassing,
 *       findingsDelta: { errors, warnings },
 *       performanceDelta: { medianMs, p95Ms },
 *     },
 *     regressions: [...],      // cases that were passing, now failing
 *     fixes:       [...],      // cases that were failing, now passing
 *     unchanged:   [...],      // same outcome both runs
 *     newCases:    [...],      // cases only in latest
 *     removedCases:[...],      // cases only in baseline
 *   }
 *
 * The nightly workflow opens a PR when `regressions.length > 0` so a
 * human can decide: real bug we ship a fix for, or expected drift we
 * accept by updating the baseline.
 *
 * Pure logic — given two suite-run JSON blobs, produce a diff. No I/O.
 */

"use strict";

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function isNonNegNumber(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Validate a suite run object has a well-formed `results` array so malformed
 * reports fail closed instead of silently reporting 0 regressions.
 */
function validateSuiteRun(run, label = "suite") {
  const bad = (msg) => { throw new Error(`NOT CHECKED: invalid ${label} report: ${msg}`); };
  if (!isPlainObject(run)) bad("expected JSON object");
  if (!Array.isArray(run.results)) bad('missing "results" array');
  const seen = new Set();
  for (let i = 0; i < run.results.length; i += 1) {
    const entry = run.results[i];
    if (!isPlainObject(entry)) bad(`results[${i}] must be an object`);
    if (typeof entry.name !== "string" || !entry.name.trim()) bad(`results[${i}].name must be a non-empty string`);
    if (seen.has(entry.name)) bad(`duplicate case name "${entry.name}"`);
    seen.add(entry.name);
    if (typeof entry.passed !== "boolean") bad(`results[${i}].passed must be a boolean`);
    if (entry.issues !== undefined && !Array.isArray(entry.issues)) bad(`results[${i}].issues must be an array`);
    if (entry.durationMs !== undefined && !isNonNegNumber(entry.durationMs)) bad(`results[${i}].durationMs must be a finite non-negative number`);
    if (entry.totals !== undefined) {
      if (!isPlainObject(entry.totals)) bad(`results[${i}].totals must be an object`);
      if (entry.totals.errors !== undefined && !isNonNegNumber(entry.totals.errors)) bad(`results[${i}].totals.errors must be a finite non-negative number`);
      if (entry.totals.warnings !== undefined && !isNonNegNumber(entry.totals.warnings)) bad(`results[${i}].totals.warnings must be a finite non-negative number`);
    }
  }
  return run;
}

/**
 * Unwrap a CLI JSON report (`{ suite: { results: [...] } }`) or direct
 * `runSuite()` object (`{ results: [...] }`) and validate its schema.
 */
function extractSuiteRun(payload, label = "suite") {
  if (!isPlainObject(payload)) throw new Error(`NOT CHECKED: invalid ${label} report: expected JSON object`);
  if (Object.prototype.hasOwnProperty.call(payload, "suite")) {
    if (!isPlainObject(payload.suite)) throw new Error(`NOT CHECKED: invalid ${label} report: "suite" must be an object`);
    return validateSuiteRun(payload.suite, label);
  }
  return validateSuiteRun(payload, label);
}

function indexByName(suiteRun) {
  const out = new Map();
  for (const r of (suiteRun && suiteRun.results) || []) {
    if (r && r.name) out.set(r.name, r);
  }
  return out;
}

function median(nums) {
  if (!nums.length) return 0;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function percentile(nums, p) {
  if (!nums.length) return 0;
  const sorted = nums.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function summariseDurations(results) {
  const durations = results
    .filter((r) => typeof r.durationMs === "number" && Number.isFinite(r.durationMs))
    .map((r) => r.durationMs);
  return {
    medianMs: median(durations),
    p95Ms: percentile(durations, 95),
    maxMs: durations.length ? Math.max(...durations) : 0,
  };
}

/**
 * Detect drift between baseline and latest suite runs.
 *
 * @param {object} args
 * @param {object} args.baseline   suiteRun JSON from prior run (or CLI `{ suite }` envelope)
 * @param {object} args.latest     suiteRun JSON from current run (or CLI `{ suite }` envelope)
 * @param {boolean} [args.strict]  when true, null/undefined baseline or latest also fail closed
 * @returns {object}               drift report
 */
function detectDrift(args) {
  if (!isPlainObject(args)) {
    throw new Error("NOT CHECKED: detectDrift requires an options object with baseline and latest");
  }
  const { baseline, latest, strict = false } = args;
  const resolveRun = (run, label) => {
    if (run != null) return extractSuiteRun(run, label);
    if (strict) throw new Error(`NOT CHECKED: invalid ${label} report: ${label} is required`);
    return { results: [] };
  };
  const normBase = resolveRun(baseline, "baseline");
  const normLatest = resolveRun(latest, "latest");

  const baseIdx = indexByName(normBase);
  const latestIdx = indexByName(normLatest);

  const baseNames = new Set(baseIdx.keys());
  const latestNames = new Set(latestIdx.keys());

  const newCases = [];
  const removedCases = [];
  const regressions = [];
  const fixes = [];
  const unchanged = [];

  for (const name of latestNames) {
    if (!baseNames.has(name)) {
      newCases.push(name);
      continue;
    }
    const base = baseIdx.get(name);
    const lat = latestIdx.get(name);
    if (base.passed === false && lat.passed === true) {
      fixes.push({ name, baselineIssues: Array.isArray(base.issues) ? base.issues : [], latestIssues: [] });
    } else if (base.passed === true && lat.passed === false) {
      regressions.push({ name, latestIssues: Array.isArray(lat.issues) ? lat.issues : [], baselineIssues: [] });
    } else {
      unchanged.push(name);
    }
  }
  for (const name of baseNames) {
    if (!latestNames.has(name)) removedCases.push(name);
  }

  // Findings delta — sums across all cases. We use this to spot the
  // "we added a noisy module" or "we silently lost a rule" pattern.
  const sumTotals = (run) => {
    let errs = 0, warns = 0;
    for (const r of run.results) {
      if (r && r.totals) {
        if (Number.isFinite(r.totals.errors)) errs += r.totals.errors;
        if (Number.isFinite(r.totals.warnings)) warns += r.totals.warnings;
      }
    }
    return { errors: errs, warnings: warns };
  };
  const baseTotals = sumTotals(normBase);
  const latestTotals = sumTotals(normLatest);

  const basePerf = summariseDurations(normBase.results);
  const latPerf = summariseDurations(normLatest.results);

  return {
    summary: {
      baselineRunId: normBase.runId || null,
      latestRunId: normLatest.runId || null,
      casesAdded: newCases.length,
      casesRemoved: removedCases.length,
      newlyFailing: regressions.length,
      newlyPassing: fixes.length,
      unchanged: unchanged.length,
      findingsDelta: {
        errors: latestTotals.errors - baseTotals.errors,
        warnings: latestTotals.warnings - baseTotals.warnings,
      },
      performanceDelta: {
        medianMs: latPerf.medianMs - basePerf.medianMs,
        p95Ms: latPerf.p95Ms - basePerf.p95Ms,
        maxMs: latPerf.maxMs - basePerf.maxMs,
      },
    },
    regressions,
    fixes,
    unchanged,
    newCases,
    removedCases,
  };
}

/**
 * Render a drift report as customer-facing markdown — suitable for a
 * nightly-run PR description.
 */
function renderDriftReport(drift) {
  if (!isPlainObject(drift) || !isPlainObject(drift.summary) || !isPlainObject(drift.summary.findingsDelta) || !Array.isArray(drift.regressions)) {
    throw new Error("NOT CHECKED: invalid drift report for rendering");
  }
  const lines = [];
  lines.push("## GateTest reliability — nightly drift report");
  lines.push("");
  const s = drift.summary;
  const medianDelta = Number.isFinite(s.performanceDelta?.medianMs) ? s.performanceDelta.medianMs : 0;
  const p95Delta = Number.isFinite(s.performanceDelta?.p95Ms) ? s.performanceDelta.p95Ms : 0;
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Cases added | ${s.casesAdded} |`);
  lines.push(`| Cases removed | ${s.casesRemoved} |`);
  lines.push(`| Newly failing | ${s.newlyFailing} |`);
  lines.push(`| Newly passing | ${s.newlyPassing} |`);
  lines.push(`| Unchanged | ${s.unchanged} |`);
  lines.push(`| Findings delta (errors) | ${s.findingsDelta.errors >= 0 ? "+" : ""}${s.findingsDelta.errors} |`);
  lines.push(`| Findings delta (warnings) | ${s.findingsDelta.warnings >= 0 ? "+" : ""}${s.findingsDelta.warnings} |`);
  lines.push(`| Median scan time Δ | ${medianDelta >= 0 ? "+" : ""}${medianDelta.toFixed(0)}ms |`);
  lines.push(`| p95 scan time Δ | ${p95Delta >= 0 ? "+" : ""}${p95Delta.toFixed(0)}ms |`);
  lines.push("");

  if (drift.regressions.length > 0) {
    lines.push(`### ⚠️ Regressions (${drift.regressions.length})`);
    lines.push("");
    for (const r of drift.regressions) {
      lines.push(`- **${r.name}**`);
      for (const issue of r.latestIssues || []) lines.push(`  - ${issue}`);
    }
    lines.push("");
  }
  if (Array.isArray(drift.fixes) && drift.fixes.length > 0) {
    lines.push(`### ✅ Fixed (${drift.fixes.length})`);
    lines.push("");
    for (const f of drift.fixes) lines.push(`- **${f.name}**`);
    lines.push("");
  }
  if (Array.isArray(drift.newCases) && drift.newCases.length > 0) {
    lines.push(`### ➕ New cases (${drift.newCases.length})`);
    lines.push("");
    for (const n of drift.newCases) lines.push(`- ${n}`);
    lines.push("");
  }
  if (Array.isArray(drift.removedCases) && drift.removedCases.length > 0) {
    lines.push(`### ➖ Removed cases (${drift.removedCases.length})`);
    lines.push("");
    for (const n of drift.removedCases) lines.push(`- ${n}`);
    lines.push("");
  }

  return lines.join("\n");
}

module.exports = {
  detectDrift,
  renderDriftReport,
  renderDriftMarkdown: renderDriftReport,
  validateSuiteRun,
  extractSuiteRun,
  median,
  percentile,
};
