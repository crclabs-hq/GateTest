// Types, labels and small helpers the scan status page and its panels share.

export interface ModuleResult {
  name: string;
  status: "passed" | "failed" | "skipped" | "pending" | "running";
  checks: number;
  issues: number;
  duration: number;
  details?: string[];
  skipped?: string;
}

export interface BudgetSummary {
  spentUsd: number;
  capUsd: number;
  capReached: boolean;
  capKind: "ai-budget" | "time" | "invocations" | null;
  filesFixed: number;
  filesRemaining: number;
  allHighSeverityCovered: boolean;
  retry: { kind: string; message: string };
}

export interface FixResult {
  status: string;
  prUrl?: string;
  prNumber?: number;
  branch?: string;
  filesFixed?: number;
  issuesFixed?: number;
  message?: string;
  error?: string;
  errors?: string[];
  failedFiles?: Array<{ file: string; issues: string[]; reason: string }>;
  budget?: BudgetSummary;
  /** HTTP status of the fix response — 402 = budget reached, nothing shipped (a free re-run, not a failure). */
  httpStatus?: number;
}


/** The scan link the page read from the URL. */
export type ScanParams = { id: string; repo: string; tier: string };

export interface FixableIssue {
  file: string;
  issue: string;
  module: string;
}

export interface ScanResult {
  status: "complete" | "failed" | "expired";
  modules: ModuleResult[];
  totalModules: number;
  completedModules: number;
  totalIssues: number;
  totalFixed: number;
  duration: number;
  repoUrl?: string;
  tier?: string;
  error?: string;
  canRetry?: boolean;
  fixableIssues?: FixableIssue[];
  /** What the engine actually covered — /api/scan/run `coverage`. */
  coverage?: { filesAnalysed: number | null; filesInRepo: number | null; truncated: boolean; engine: string | null; licensedNotChecked?: { module: string; label: string; reason: string }[] };
  /** GT-3.12: the time budget cut the run, or (GT-F.94) a module did not complete and `partial.crashed` names it. `partial.sentence` is the one sentence every surface prints. */
  partial?: { status: "PARTIAL" | "NOT_CHECKED"; ran: number; intended: number; deferred: number; seconds: number | null; crashed?: string[]; sentence: string } | null;
  checked?: "full" | "partial" | "not_checked";
  /** GT-F.99: a CI fix that could not run for this repository (`ci_fix.not_checked`); absent when none. */
  ciFix?: { status: "not_checked"; sentence: string } | null;
  /** The engine's verdict and what the budget never started (`deferred[].module`): names the modules that did not run. */
  engineMeta?: { gateStatus?: string; deferred?: Array<{ module: string }> } | null;
}

export const MODULE_LABELS: Record<string, string> = {
  syntax: "Syntax validation",
  lint: "Linting checks",
  secrets: "Secret detection",
  codeQuality: "Code quality",
  security: "Security scan",
  accessibility: "Accessibility audit",
  seo: "SEO validation",
  links: "Link checking",
  compatibility: "Compatibility",
  dataIntegrity: "Data integrity",
  documentation: "Documentation",
  performance: "Performance",
  aiReview: "AI code review",
  fakeFixDetector: "Fake-fix detector",
  dependencyFreshness: "Dependency freshness",
  maliciousDeps: "Malicious deps (supply-chain)",
  licenses: "License compliance",
  iacSecurity: "IaC security (Docker/K8s/TF)",
  ciHardening: "CI/CD hardening",
  migrations: "SQL migration safety",
  authFlaws: "Auth flaws",
  flakyTests: "Flaky-test detector",
};


/** How many module names the partial-scan notice lists before "and N more". */
export const NOT_RUN_LISTED = 12;

// ---- what the page may say, decided from what the status API returned (zero imports: tests load this file) ----

/** The states GET /api/scan/status reports in its `status` field. */
export type ScanPhase =
  | "complete"
  | "failed"
  | "expired"
  | "queued"
  | "running"
  | "not_started"
  | "awaiting_payment";

const PHASES: ReadonlySet<string> = new Set(["complete", "failed", "expired", "queued", "running", "not_started", "awaiting_payment"]);

/** A queued scan that has waited this long is called delayed: the worker has not picked it up. */
export const DELAYED_AFTER_SECONDS = 120;

export function phaseOf(status: unknown): ScanPhase | null {
  return typeof status === "string" && PHASES.has(status) ? (status as ScanPhase) : null;
}

/** True while the server is still working on (or has not yet started) the scan. */
export function isWaiting(phase: ScanPhase | null): boolean {
  return phase === "queued" || phase === "running";
}

export function isDelayed(phase: ScanPhase | null, ageSeconds: unknown): boolean {
  return phase === "queued" && typeof ageSeconds === "number" && ageSeconds >= DELAYED_AFTER_SECONDS;
}

/** "850ms", "12.3s", "2m 05s": a duration in milliseconds a person can read. */
export function formatDuration(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

/** "3 minutes", "45 seconds": how long a queued scan has waited. */
export function formatAge(seconds: unknown): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 90) return `${Math.round(seconds)} seconds`;
  return `${Math.round(seconds / 60)} minutes`;
}

/** How the status lookup's HTTP answer reads: no such scan, or a lookup that itself broke. */
export function lookupFailureKind(httpStatus: number): "no_scan" | "lookup_failed" {
  return httpStatus === 400 || httpStatus === 404 ? "no_scan" : "lookup_failed";
}

/**
 * The line above the fix button: how many findings the fix engine can take and
 * how many it cannot, never "fix all N" when some are not fixable.
 */
export function fixScopeSentence(totalIssues: number, fixable: number): string {
  if (fixable <= 0) return "None of these findings can be fixed automatically. They need manual review.";
  if (fixable >= totalIssues) return `Fix ${fixable} issue${fixable === 1 ? "" : "s"} automatically`;
  const rest = totalIssues - fixable;
  return `Fix ${fixable} of ${totalIssues} issues automatically (${rest} need${rest === 1 ? "s" : ""} manual review)`;
}

/** The host a repo URL names, for host-specific copy; "" when it is not a URL. */
export function repoHost(repoUrl: string): string {
  try {
    return new URL(repoUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function isGithubRepo(repoUrl: string): boolean {
  return repoHost(repoUrl) === "github.com";
}

/** A paid scan is one with a checkout session behind it (a Stripe checkout session id). */
export function hasPaidSession(sessionId: string): boolean {
  return /^cs_/.test(sessionId);
}

/** How often the page asks again while a scan is queued or running. */
export const POLL_MS = 5000;

/** The modules the engine reported as not run (skipped): never counted as passes. */
export function skippedModuleNames(modules: ReadonlyArray<{ name: string; status: string }>): string[] {
  return modules.filter((m) => m.status === "skipped").map((m) => m.name);
}

/** What a stored scan (GET /api/scan/status) is read as: only fields the server sent, nothing invented. */
export interface HydratedScan<M> {
  status: "complete" | "failed" | "expired";
  modules: M[];
  totalModules: number;
  completedModules: number;
  /** Raw: undefined when the server sent no number (never coerced to 0, so "no count" cannot read as "no issues"). */
  totalIssues: number | undefined;
  totalFixed: number;
  duration: number;
  repoUrl?: string;
  tier?: string;
  error?: string;
  partial: unknown;
  checked: unknown;
  ciFix: unknown;
  engineMeta: unknown;
}

/** The finished scan the page shows after a reload: the stored rows, so every finding is still there. */
export function toScanResult<M>(data: Record<string, unknown>, status: HydratedScan<M>["status"]): HydratedScan<M> {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    status,
    modules: Array.isArray(data.modules) ? (data.modules as M[]) : [],
    totalModules: num(data.totalModules),
    completedModules: num(data.completedModules),
    totalIssues: typeof data.totalIssues === "number" && Number.isFinite(data.totalIssues) ? data.totalIssues : undefined,
    totalFixed: num(data.totalFixed),
    duration: num(data.duration),
    repoUrl: typeof data.repoUrl === "string" ? data.repoUrl : undefined,
    tier: typeof data.tier === "string" ? data.tier : undefined,
    error: typeof data.error === "string" ? data.error : undefined,
    partial: data.partial ?? null,
    checked: data.checked,
    ciFix: data.ciFix ?? null,
    engineMeta: data.engineMeta ?? null,
  };
}

/** The notice when a cut response sent no sentence: names the module(s) that did not complete, else the time budget (GT-F.94: a crash is never blamed on the budget). */
export function cutFallbackSentence(crashed: string[] | undefined): string {
  if (crashed && crashed.length > 0) {
    return `${crashed.slice(0, 3).join(", ")}${crashed.length > 3 ? `, and ${crashed.length - 3} more` : ""} did not complete — this is not a pass.`;
  }
  return "The scan was cut short by its time budget — this is not a pass.";
}

// ---- one definition of "clean" ----------------------------------------------------------------

interface RunFacts {
  modules?: ReadonlyArray<{ name: string; status: string; crashed?: unknown }> | null;
  engineMeta?: { deferred?: ReadonlyArray<{ module: string }> | null; crashed?: { names?: ReadonlyArray<string> | null } | null } | null;
  partial?: { crashed?: ReadonlyArray<string> | null } | null;
}

/**
 * Every module that did not run to completion, by name: rows the engine skipped, rows stamped `crashed`
 * (a module that threw or timed out, GT-F.94: the stamp is on the stored row, a replayed scan keeps it as
 * `engineMeta.crashed.names`), the modules the time budget never started (`engineMeta.deferred`) and the names
 * the verdict lists (`partial.crashed`). The one list every surface reads, so none of them can call a run that
 * skipped something clean.
 */
export function notRunNames(r: RunFacts | null | undefined): string[] {
  const out: string[] = [];
  // A row is run only when its status is exactly passed or failed; skipped, crashed, pending, running, error, timeout
  // or any status this page does not know did not give a result.
  for (const m of r?.modules ?? []) if (m && (m.crashed || (m.status !== "passed" && m.status !== "failed"))) out.push(String(m.name));
  for (const d of r?.engineMeta?.deferred ?? []) if (d && d.module) out.push(String(d.module));
  for (const n of r?.engineMeta?.crashed?.names ?? []) out.push(String(n));
  for (const n of r?.partial?.crashed ?? []) out.push(String(n));
  return Array.from(new Set(out));
}

/** The engine verdicts that are not a clean pass (`gate-verdict.js`: PARTIAL / NOT_CHECKED; BLOCKED and REPORT_ONLY from the CLI). */
const CLEAN_GATE_STATUS = new Set(["PASSED"]);

/**
 * "Clean" is a positive definition, the only state that may wear "All Clear" or "passed all checks": the issue count
 * is the number 0 (a missing count is not zero), at least one module was reported and EVERY module's status is
 * exactly `passed`, nothing is in `notRun`, the time budget did not cut the run, the engine did not say partial or
 * not checked (a stored row from before that field existed has none: that is clean), and the engine verdict, when
 * there is one, is PASSED. Anything else with zero issues is "No issues in what ran. Not a pass."
 */
export function isClean(a: {
  totalIssues: unknown;
  modules: ReadonlyArray<{ status: string }> | null | undefined;
  notRun: ReadonlyArray<string>;
  cut: string | null;
  checked?: unknown;
  gateStatus?: unknown;
}): boolean {
  const rows = a.modules ?? [];
  return (
    a.totalIssues === 0 &&
    rows.length > 0 &&
    rows.every((m) => m && m.status === "passed") &&
    a.notRun.length === 0 &&
    !a.cut &&
    (a.checked === undefined || a.checked === null || a.checked === "full") &&
    (a.gateStatus === undefined || a.gateStatus === null || CLEAN_GATE_STATUS.has(String(a.gateStatus)))
  );
}

/** The sentence for a run with no findings that is not a pass: never a suite size, never a pass. */
export function notAPassLine(a: { totalIssues: unknown; modules: ReadonlyArray<{ name: string }>; notRun: ReadonlyArray<string> }): string {
  if (typeof a.totalIssues !== "number") return "The scan did not report an issue count. Not a pass.";
  if (a.modules.length === 0) return "The scan reported no modules, so nothing was checked. Not a pass.";
  const ran = ranCount(a.modules, a.notRun);
  if (a.notRun.length > 0) return notAPassSentence(ran, a.notRun.length);
  return "No issues were reported, but the result did not confirm that every module passed. Not a pass.";
}

/** The sentence for a zero-issue run that did not run everything. */
export function notAPassSentence(modules: number, notRun: number): string {
  return `No issues in the ${modules} module${modules === 1 ? "" : "s"} that ran; ${notRun} did not run. Not a pass.`;
}

/** The headline of a finished scan. */
export function headlineOf(a: { totalIssues: unknown; clean: boolean; cut: { status: string } | null; ran?: number }): string {
  if (typeof a.totalIssues !== "number") return "Result Incomplete";
  if (a.totalIssues > 0) return `${a.totalIssues} Issue${a.totalIssues > 1 ? "s" : ""} Found${a.cut ? " (partial scan)" : ""}`;
  if (a.cut) return a.cut.status === "NOT_CHECKED" ? "Not Checked" : "Partial Scan";
  if (a.clean) return "All Clear";
  return a.ran === 0 ? "Nothing Was Checked" : "No Issues in What Ran";
}

/**
 * Why a row that did not run says it did not. The engine stamps `crashed` with the error text
 * (cli-engine-runner.js translateResult: `String(r.error)`, only when the module recorded no error check) and keeps that text
 * out of `details` and out of `issues`: so the reason is the stamp when it is a string, just "did not complete" when it is
 * not (never a boolean, never a detail line: those are real findings). Any other status is named as it is.
 */
export function notRunReason(row: { status: string; crashed?: unknown; skipped?: string }): string {
  if (row.crashed) return typeof row.crashed === "string" && row.crashed.trim() ? `did not complete: ${row.crashed.trim()}` : "did not complete";
  if (row.skipped) return row.skipped;
  return row.status === "skipped" ? "" : `no result (status: ${String(row.status)})`;
}

/** "owner/name" of a repository URL, for a headline that says which scan this is. */
export function repoSlugOf(repoUrl: string): string {
  try {
    const parts = new URL(repoUrl).pathname.split("/").filter(Boolean);
    return parts.length >= 2 ? `${parts[0]}/${parts[1].replace(/\.git$/, "")}` : repoUrl;
  } catch {
    return repoUrl;
  }
}

/** How many of the rows ran to completion. */
export function ranCount(modules: ReadonlyArray<{ name: string }>, notRun: ReadonlyArray<string>): number {
  return modules.filter((m) => !notRun.includes(m.name)).length;
}

/** How many findings a module that did not complete had recorded before it stopped (they are listed and counted), as a suffix for its reason. */
export function recordedBeforeStop(row: { issues?: number }): string {
  const n = typeof row.issues === "number" && row.issues > 0 ? row.issues : 0;
  return n > 0 ? ` · ${n} finding${n === 1 ? "" : "s"} recorded before it stopped` : "";
}
