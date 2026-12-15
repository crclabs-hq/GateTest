/**
 * Shared types and helpers for the in-memory scan-module fallback system.
 * Every module inspects real files — no fallthrough defaults or placeholders.
 */

export interface RepoFile {
  path: string;
  content: string;
}

export interface ModuleOutput {
  checks: number;
  issues: number;
  details: string[];
  skipped?: string;
  costUsd?: number;
  tokensIn?: number;
  tokensOut?: number;
}

export interface ModuleContext {
  owner: string;
  repo: string;
  files: string[];
  fileContents: RepoFile[];
  token?: string;
  deadlineMs?: number;
}

export type ModuleRunner = (ctx: ModuleContext) => Promise<ModuleOutput>;

const FULL_MODULES: string[] = [
  "syntax", "lint", "secrets", "codeQuality", "security", "accessibility",
  "seo", "links", "compatibility", "dataIntegrity", "documentation", "performance",
  "aiReview", "fakeFixDetector", "dependencyFreshness", "maliciousDeps", "licenses",
  "iacSecurity", "ciHardening", "migrations", "authFlaws", "flakyTests", "mutationAnalysis",
];

// Must stay in sync with AI_COST_MODULES in lib/scan-redaction.js.
const AI_COST_MODULE_NAMES = new Set(["aiReview", "fakeFixDetector"]);
const QUICK_SHADOW_MODULES: string[] = FULL_MODULES.filter((name) => !AI_COST_MODULE_NAMES.has(name));

export const TIERS: Record<string, string[]> = {
  quick: ["syntax", "lint", "secrets", "codeQuality"],
  full: FULL_MODULES,
  scan_fix: FULL_MODULES,
  nuclear: FULL_MODULES,
  quick_shadow: QUICK_SHADOW_MODULES,
  deterministic: QUICK_SHADOW_MODULES,
};

export const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;
export const TEST_PATH_RE = /(^|\/)(test|tests|__tests__|spec)(\/|$)|\.(test|spec)\./i;
export const NPM_REGISTRY = "https://registry.npmjs.org";
export const HTTP_TIMEOUT_MS = 6000;
export const MAX_CONCURRENT = 8;
export const MAX_DEPS = 100;
export const MODULE_BUDGET_MS = 15_000;

export const isTestPath = (p: string): boolean => TEST_PATH_RE.test(p);

export const hasFile = (ctx: ModuleContext, needle: string): boolean => {
  const n = needle.toLowerCase();
  return ctx.files.some((p) => p.toLowerCase() === n);
};

export const hasAny = (ctx: ModuleContext, names: string[]): boolean => names.some((n) => hasFile(ctx, n));

export const findFile = (ctx: ModuleContext, path: string): RepoFile | undefined =>
  ctx.fileContents.find((f) => f.path === path);

export function parseJsonSafe<T = Record<string, unknown>>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/** 1-based line number for a character offset in source text. */
export function lineOf(content: string, idx: number): number {
  let n = 1;
  for (let i = 0; i < idx && i < content.length; i++) if (content[i] === "\n") n++;
  return n;
}

export function scanLineRules(
  f: RepoFile,
  rules: ReadonlyArray<{ re: RegExp; msg: string }>,
  details: string[],
  content = f.content
): { checks: number; issues: number } {
  let checks = 0;
  let issues = 0;
  for (const r of rules) {
    checks++;
    const m = r.re.exec(content);
    if (m) {
      issues++;
      details.push(`${f.path}:${lineOf(content, m.index)}: ${r.msg}`);
    }
  }
  return { checks, issues };
}

/** Run async work over `items` with bounded concurrency and a wall-clock deadline. */
export async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
  deadlineAt: number
): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) {
      if (Date.now() > deadlineAt) return;
      const item = queue.shift();
      if (item !== undefined) await fn(item);
    }
  });
  await Promise.all(workers);
}
