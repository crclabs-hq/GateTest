// The pure decisions behind the report kit, kept apart from the components
// so tests/report-kit.test.js can pin each one with a control pair.
// No imports: Node's type stripping loads this file as it is.

/** The five verdict marks: shape carries the meaning, never hue alone. */
export type VerdictKind = "found" | "passed" | "notChecked" | "failed" | "running" | "missing";

/** Which of the hero mark's drawings a verdict uses (data-mark in report.css). */
export function markShape(kind: VerdictKind): "found" | "passed" | "ring" | "running" {
  if (kind === "found") return "found";
  if (kind === "passed") return "passed";
  if (kind === "running") return "running";
  return "ring"; // not checked, failed to run, nothing found: nothing was concluded
}

/**
 * The tablist's keyboard contract (WAI-ARIA tabs, automatic activation):
 * ArrowRight / ArrowLeft wrap, Home and End jump. Any other key is not a tab
 * key and returns null so the caller leaves the event alone.
 */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (current + 1) % count;
  if (key === "ArrowLeft") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

interface ModuleLike {
  name: string;
  status: string;
}

/** Names of the checks that found problems, in the order the scan reported them. */
export function failingModules(modules: readonly ModuleLike[]): string[] {
  return modules.filter((m) => m.status === "failed").map((m) => m.name);
}

/** How many modules ended in each state; a skipped module is never a pass. */
export function moduleTally(modules: readonly ModuleLike[]): { passed: number; failed: number; notChecked: number } {
  let passed = 0;
  let failed = 0;
  let notChecked = 0;
  for (const m of modules) {
    if (m.status === "passed") passed += 1;
    else if (m.status === "failed") failed += 1;
    else if (m.status === "skipped") notChecked += 1;
  }
  return { passed, failed, notChecked };
}

/** "1.2 s" or "340 ms": a duration in milliseconds, printed with its unit. */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "not recorded";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`;
}
