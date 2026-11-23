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
  /** "not_checked" (503): the stored scan could not be read; nothing ran and nothing was charged. */
  state?: string;
  /** Selected findings that are not in the scan this purchase paid for (named, never silently dropped). */
  refusedFindings?: Array<{ id?: string; file?: string; line?: number; module?: string }>;
  legacyIssueList?: { ignoredClientText: boolean; message: string };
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



/** How many module names the partial-scan notice lists before "and N more". */
export const NOT_RUN_LISTED = 12;

/** The notice when a cut response sent no sentence: names the module(s) that did not complete, else the time budget (GT-F.94: a crash is never blamed on the budget). */
export function cutFallbackSentence(crashed: string[] | undefined): string {
  if (crashed && crashed.length > 0) {
    return `${crashed.slice(0, 3).join(", ")}${crashed.length > 3 ? `, and ${crashed.length - 3} more` : ""} did not complete — this is not a pass.`;
  }
  return "The scan was cut short by its time budget — this is not a pass.";
}
