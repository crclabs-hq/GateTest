import { describe, expect, test } from "bun:test";
import {
  detectDrift,
  extractSuiteRun,
  median,
  percentile,
  renderDriftMarkdown,
  renderDriftReport,
  validateSuiteRun,
} from "../drift-detector.js";

describe("median", () => {
  test("returns 0 for an empty array", () => {
    expect(median([])).toBe(0);
  });

  test("returns the sole element for a single-item array", () => {
    expect(median([42])).toBe(42);
  });

  test("computes the middle value for odd-length unsorted arrays without mutating input", () => {
    const nums = [30, 10, 20];
    expect(median(nums)).toBe(20);
    expect(nums).toEqual([30, 10, 20]);
  });

  test("computes the average of the two middle values for even-length arrays", () => {
    expect(median([40, 10, 30, 20])).toBe(25);
  });
});

describe("percentile", () => {
  test("returns 0 for an empty array", () => {
    expect(percentile([], 95)).toBe(0);
  });

  test("computes boundary and intermediate percentiles without mutating input", () => {
    const nums = [50, 10, 40, 20, 30];
    expect(percentile(nums, 0)).toBe(10);
    expect(percentile(nums, 50)).toBe(30);
    expect(percentile(nums, 95)).toBe(50);
    expect(percentile(nums, 100)).toBe(50);
    expect(nums).toEqual([50, 10, 40, 20, 30]);
  });

  test("computes p95 accurately on a 100-element distribution", () => {
    const nums = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(nums, 95)).toBe(96);
  });
});

describe("validateSuiteRun", () => {
  test("returns a valid suite run unchanged", () => {
    const run = {
      runId: "run-1",
      results: [
        {
          name: "case-a",
          passed: true,
          issues: [],
          durationMs: 0,
          totals: { errors: 0, warnings: 2 },
        },
        {
          name: "case-b",
          passed: false,
          issues: ["missing header"],
          durationMs: 125.5,
          totals: { errors: 1 },
        },
      ],
    };
    expect(validateSuiteRun(run)).toBe(run);
  });

  test("rejects non-object reports with custom label", () => {
    for (const bad of [null, undefined, [], "suite", 42]) {
      expect(() => validateSuiteRun(bad, "baseline")).toThrow(
        "NOT CHECKED: invalid baseline report: expected JSON object"
      );
    }
  });

  test("rejects missing or non-array results", () => {
    expect(() => validateSuiteRun({})).toThrow(
      'NOT CHECKED: invalid suite report: missing "results" array'
    );
    expect(() => validateSuiteRun({ results: {} })).toThrow(
      'NOT CHECKED: invalid suite report: missing "results" array'
    );
  });

  test("rejects malformed entries, blank names, and duplicate names", () => {
    expect(() => validateSuiteRun({ results: [null] })).toThrow(
      "results[0] must be an object"
    );
    expect(() => validateSuiteRun({ results: [[]] })).toThrow(
      "results[0] must be an object"
    );
    expect(() => validateSuiteRun({ results: [{ name: "   ", passed: true }] })).toThrow(
      "results[0].name must be a non-empty string"
    );
    expect(() => validateSuiteRun({ results: [{ name: 123, passed: true }] })).toThrow(
      "results[0].name must be a non-empty string"
    );
    expect(() =>
      validateSuiteRun({
        results: [
          { name: "dup", passed: true },
          { name: "dup", passed: false },
        ],
      })
    ).toThrow('duplicate case name "dup"');
  });

  test("rejects invalid passed, issues, durationMs, and totals fields", () => {
    expect(() =>
      validateSuiteRun({ results: [{ name: "a", passed: "true" }] })
    ).toThrow("results[0].passed must be a boolean");

    expect(() =>
      validateSuiteRun({ results: [{ name: "a", passed: true, issues: "err" }] })
    ).toThrow("results[0].issues must be an array");

    for (const badDuration of [-1, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
      expect(() =>
        validateSuiteRun({
          results: [{ name: "a", passed: true, durationMs: badDuration }],
        })
      ).toThrow("results[0].durationMs must be a finite non-negative number");
    }

    for (const badTotals of [null, [], "bad"]) {
      expect(() =>
        validateSuiteRun({
          results: [{ name: "a", passed: true, totals: badTotals }],
        })
      ).toThrow("results[0].totals must be an object");
    }

    expect(() =>
      validateSuiteRun({
        results: [{ name: "a", passed: true, totals: { errors: -1 } }],
      })
    ).toThrow("results[0].totals.errors must be a finite non-negative number");

    expect(() =>
      validateSuiteRun({
        results: [{ name: "a", passed: true, totals: { warnings: Number.NaN } }],
      })
    ).toThrow("results[0].totals.warnings must be a finite non-negative number");
  });
});

describe("extractSuiteRun", () => {
  test("accepts a direct suite run object", () => {
    const direct = { runId: "direct-1", results: [{ name: "c1", passed: true }] };
    expect(extractSuiteRun(direct, "latest")).toBe(direct);
  });

  test("unwraps a CLI { suite } envelope", () => {
    const inner = { runId: "cli-1", results: [{ name: "c1", passed: true }] };
    expect(extractSuiteRun({ suite: inner, generatedAt: "2026-01-01" }, "latest")).toBe(
      inner
    );
  });

  test("fails closed on non-object payload or non-object suite envelope", () => {
    expect(() => extractSuiteRun(null, "baseline")).toThrow(
      "NOT CHECKED: invalid baseline report: expected JSON object"
    );
    expect(() => extractSuiteRun({ suite: null }, "baseline")).toThrow(
      'NOT CHECKED: invalid baseline report: "suite" must be an object'
    );
    expect(() => extractSuiteRun({ suite: [] }, "latest")).toThrow(
      'NOT CHECKED: invalid latest report: "suite" must be an object'
    );
  });

  test("validates the unwrapped suite contents", () => {
    expect(() =>
      extractSuiteRun({ suite: { results: [{ name: "x", passed: 1 }] } }, "latest")
    ).toThrow("NOT CHECKED: invalid latest report: results[0].passed must be a boolean");
  });
});

describe("detectDrift", () => {
  test("classifies regressions, fixes, unchanged, added, removed, findings, and perf deltas", () => {
    const baseline = {
      runId: "base-001",
      results: [
        {
          name: "case-pass-stay",
          passed: true,
          durationMs: 100,
          totals: { errors: 0, warnings: 1 },
        },
        {
          name: "case-fail-stay",
          passed: false,
          issues: ["still broken"],
          durationMs: 200,
          totals: { errors: 2, warnings: 0 },
        },
        {
          name: "case-regress",
          passed: true,
          durationMs: 300,
          totals: { errors: 0, warnings: 2 },
        },
        {
          name: "case-fix",
          passed: false,
          issues: ["old failure"],
          durationMs: 400,
          totals: { errors: 3, warnings: 1 },
        },
        {
          name: "case-removed",
          passed: true,
          durationMs: 500,
          totals: { errors: 0, warnings: 0 },
        },
      ],
    };

    const latest = {
      runId: "latest-002",
      results: [
        {
          name: "case-pass-stay",
          passed: true,
          durationMs: 120,
          totals: { errors: 0, warnings: 1 },
        },
        {
          name: "case-fail-stay",
          passed: false,
          issues: ["still broken"],
          durationMs: 220,
          totals: { errors: 2, warnings: 0 },
        },
        {
          name: "case-regress",
          passed: false,
          issues: ["new rule violation", "timeout"],
          durationMs: 350,
          totals: { errors: 4, warnings: 1 },
        },
        {
          name: "case-fix",
          passed: true,
          durationMs: 380,
          totals: { errors: 0, warnings: 0 },
        },
        {
          name: "case-added",
          passed: true,
          durationMs: 600,
          totals: { errors: 1, warnings: 0 },
        },
      ],
    };

    const drift = detectDrift({ baseline, latest });

    expect(drift).toEqual({
      summary: {
        baselineRunId: "base-001",
        latestRunId: "latest-002",
        casesAdded: 1,
        casesRemoved: 1,
        newlyFailing: 1,
        newlyPassing: 1,
        unchanged: 2,
        findingsDelta: { errors: 2, warnings: -2 },
        performanceDelta: { medianMs: 50, p95Ms: 100, maxMs: 100 },
      },
      regressions: [
        {
          name: "case-regress",
          latestIssues: ["new rule violation", "timeout"],
          baselineIssues: [],
        },
      ],
      fixes: [
        {
          name: "case-fix",
          baselineIssues: ["old failure"],
          latestIssues: [],
        },
      ],
      unchanged: ["case-pass-stay", "case-fail-stay"],
      newCases: ["case-added"],
      removedCases: ["case-removed"],
    });
  });

  test("accepts CLI { suite } envelopes and defaults omitted issues, totals, and durations", () => {
    const drift = detectDrift({
      baseline: {
        suite: {
          results: [
            { name: "flips-fail", passed: true },
            { name: "flips-pass", passed: false },
          ],
        },
      },
      latest: {
        suite: {
          results: [
            { name: "flips-fail", passed: false },
            { name: "flips-pass", passed: true },
          ],
        },
      },
      strict: true,
    });

    expect(drift.summary).toEqual({
      baselineRunId: null,
      latestRunId: null,
      casesAdded: 0,
      casesRemoved: 0,
      newlyFailing: 1,
      newlyPassing: 1,
      unchanged: 0,
      findingsDelta: { errors: 0, warnings: 0 },
      performanceDelta: { medianMs: 0, p95Ms: 0, maxMs: 0 },
    });
    expect(drift.regressions).toEqual([
      { name: "flips-fail", latestIssues: [], baselineIssues: [] },
    ]);
    expect(drift.fixes).toEqual([
      { name: "flips-pass", baselineIssues: [], latestIssues: [] },
    ]);
  });

  test("treats null/undefined baseline or latest as empty runs when strict is false", () => {
    const latestOnly = detectDrift({
      baseline: null,
      latest: { runId: "l1", results: [{ name: "a", passed: true, durationMs: 50 }] },
    });
    expect(latestOnly.summary.baselineRunId).toBeNull();
    expect(latestOnly.summary.latestRunId).toBe("l1");
    expect(latestOnly.newCases).toEqual(["a"]);
    expect(latestOnly.removedCases).toEqual([]);
    expect(latestOnly.summary.performanceDelta).toEqual({
      medianMs: 50,
      p95Ms: 50,
      maxMs: 50,
    });

    const baselineOnly = detectDrift({
      baseline: { runId: "b1", results: [{ name: "a", passed: true, durationMs: 80 }] },
      latest: undefined,
    });
    expect(baselineOnly.summary.latestRunId).toBeNull();
    expect(baselineOnly.removedCases).toEqual(["a"]);
    expect(baselineOnly.summary.performanceDelta).toEqual({
      medianMs: -80,
      p95Ms: -80,
      maxMs: -80,
    });
  });

  test("fails closed when strict is true and baseline or latest is missing", () => {
    const valid = { results: [] };
    expect(() =>
      detectDrift({ baseline: null, latest: valid, strict: true })
    ).toThrow("NOT CHECKED: invalid baseline report: baseline is required");
    expect(() =>
      detectDrift({ baseline: valid, latest: undefined, strict: true })
    ).toThrow("NOT CHECKED: invalid latest report: latest is required");
  });

  test("fails closed on invalid args or malformed reports", () => {
    expect(() => detectDrift(null)).toThrow(
      "NOT CHECKED: detectDrift requires an options object with baseline and latest"
    );
    expect(() =>
      detectDrift({ baseline: { results: "bad" }, latest: { results: [] } })
    ).toThrow('NOT CHECKED: invalid baseline report: missing "results" array');
    expect(() =>
      detectDrift({ baseline: { results: [] }, latest: { results: "bad" } })
    ).toThrow('NOT CHECKED: invalid latest report: missing "results" array');
  });
});

describe("renderDriftReport", () => {
  test("exports renderDriftMarkdown as an alias for renderDriftReport", () => {
    expect(renderDriftMarkdown).toBe(renderDriftReport);
  });

  test("renders summary table and all detail sections for a populated drift report", () => {
    const drift = detectDrift({
      baseline: {
        runId: "base",
        results: [
          { name: "stable", passed: true, durationMs: 200, totals: { errors: 1, warnings: 3 } },
          { name: "regressed", passed: true, durationMs: 200, totals: { errors: 0, warnings: 0 } },
          { name: "fixed", passed: false, issues: ["prior error"], durationMs: 200 },
          { name: "dropped", passed: true, durationMs: 200 },
        ],
      },
      latest: {
        runId: "latest",
        results: [
          { name: "stable", passed: true, durationMs: 175, totals: { errors: 3, warnings: 1 } },
          {
            name: "regressed",
            passed: false,
            issues: ["rule A failed", "rule B failed"],
            durationMs: 175,
          },
          { name: "fixed", passed: true, durationMs: 175 },
          { name: "added", passed: true, durationMs: 175 },
        ],
      },
    });

    const md = renderDriftReport(drift);

    expect(md).toContain("## GateTest reliability — nightly drift report");
    expect(md).toContain("| Cases added | 1 |");
    expect(md).toContain("| Cases removed | 1 |");
    expect(md).toContain("| Newly failing | 1 |");
    expect(md).toContain("| Newly passing | 1 |");
    expect(md).toContain("| Unchanged | 1 |");
    expect(md).toContain("| Findings delta (errors) | +2 |");
    expect(md).toContain("| Findings delta (warnings) | -2 |");
    expect(md).toContain("| Median scan time Δ | -25ms |");
    expect(md).toContain("| p95 scan time Δ | -25ms |");
    expect(md).toContain("### ⚠️ Regressions (1)");
    expect(md).toContain("- **regressed**");
    expect(md).toContain("  - rule A failed");
    expect(md).toContain("  - rule B failed");
    expect(md).toContain("### ✅ Fixed (1)");
    expect(md).toContain("- **fixed**");
    expect(md).toContain("### ➕ New cases (1)");
    expect(md).toContain("- added");
    expect(md).toContain("### ➖ Removed cases (1)");
    expect(md).toContain("- dropped");
  });

  test("omits empty detail sections and falls back to +0ms when performanceDelta is absent", () => {
    const md = renderDriftReport({
      summary: {
        casesAdded: 0,
        casesRemoved: 0,
        newlyFailing: 0,
        newlyPassing: 0,
        unchanged: 3,
        findingsDelta: { errors: 0, warnings: 0 },
      },
      regressions: [],
      fixes: [],
      newCases: [],
      removedCases: [],
    });

    expect(md).toContain("| Findings delta (errors) | +0 |");
    expect(md).toContain("| Findings delta (warnings) | +0 |");
    expect(md).toContain("| Median scan time Δ | +0ms |");
    expect(md).toContain("| p95 scan time Δ | +0ms |");
    expect(md).not.toContain("Regressions");
    expect(md).not.toContain("Fixed");
    expect(md).not.toContain("New cases");
    expect(md).not.toContain("Removed cases");
  });

  test("fails closed when given a malformed drift object", () => {
    for (const bad of [
      null,
      {},
      { summary: {} },
      { summary: { findingsDelta: {} } },
      { summary: { findingsDelta: {} }, regressions: "invalid" },
    ]) {
      expect(() => renderDriftReport(bad)).toThrow(
        "NOT CHECKED: invalid drift report for rendering"
      );
    }
  });
});
