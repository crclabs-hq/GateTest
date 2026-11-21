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

/** The notice when a cut response sent no sentence: names the module(s) that did not complete, else the time budget (GT-F.94: a crash is never blamed on the budget). */
export function cutFallbackSentence(crashed: string[] | undefined): string {
  if (crashed && crashed.length > 0) {
    return `${crashed.slice(0, 3).join(", ")}${crashed.length > 3 ? `, and ${crashed.length - 3} more` : ""} did not complete — this is not a pass.`;
  }
  return "The scan was cut short by its time budget — this is not a pass.";
}
