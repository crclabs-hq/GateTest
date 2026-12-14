/**
 * Engine dispatch — ONE place that decides which engine runs for a tier.
 *
 * Before 2026-08-18 only /api/scan/run bridged to the real module-engine CLI
 * engine (via cli-engine-runner.js). scan-executor.runScan — the path behind
 * the worker tick (every GitHub App / Gluecron push, every Continuous
 * subscriber), the Stripe webhook (every paid one-time scan bought through
 * checkout) and /api/v1/scan — ran the 23-module in-memory `runTier` on a
 * 50-file sample. The Marketplace listing promised "N modules on every
 * push"; the worker ran four. This module closes that gap by construction:
 * every hosted scan path calls `runEngineForTier`, so there is no second
 * place for the decision to drift.
 *
 * Tiers → engine:
 *   quick                 → CLI engine, `quick` suite — the free preview and the
 *                           $29 Quick Scan. Until 2026-09-13 this was the
 *                           in-memory runTier, which judged expressjs/express's
 *                           config-only `.npmrc` a committed credential (a
 *                           blocking error) while the CLI passed the same repo
 *                           with 0 blocking findings. The first repo a prospect
 *                           tries must be judged by the engine the /precision
 *                           page measures, not by a second scanner.
 *   quick_shadow          → in-memory runTier (the redacted upsell preview wired
 *                           to runTier's MODULES map)
 *   deterministic         → CLI engine, `full` suite, Anthropic-calling modules
 *                           skipped (every-push scans: unlimited, zero AI spend)
 *   full, scan_fix        → CLI engine, `full` suite
 *   nuclear               → CLI engine, `nuclear` suite
 *
 * `GATETEST_DISABLE_CLI_ENGINE=1` forces runTier everywhere (emergency lever).
 * A CLI-engine failure does NOT fall back to runTier: the engine runs in a child
 * process and any way it fails to answer is NOT CHECKED with a reason
 * (`engineNotChecked`, scan-memory-budget.js ENGINE_REASONS), because running the
 * same input again on the web process's heap is what ended it (KI 221).
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { OUT_OF_MEMORY_NOT_CHECKED, ENGINE_REASONS } = require("./scan-memory-budget") as { OUT_OF_MEMORY_NOT_CHECKED: string; ENGINE_REASONS: Record<string, { terminal: boolean; text: string }> };
import { runTier, type RepoFile, type ModuleResultEnvelope } from "./scan-modules";
import { TIERS } from "./checkout-tiers";
import * as unreadLockfiles from "../../../src/core/supply-chain/unread-lockfiles";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { releaseSpoolsOf } = require("./snapshot-spool") as { releaseSpoolsOf: (files: unknown) => number };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { redactForLog } = require("./api-error") as { redactForLog: (text: string) => string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { licensedModulesForTier, entitlementMeta } = require("./licensed-entitlement") as {
  licensedModulesForTier: (tier: string, opts?: { entitlements?: string[] }) => string[];
  entitlementMeta: (tier: string, licensed: string[], opts?: { packEntitlements?: { status: string; entitlements: string[]; reason?: string | null } }) => Record<string, unknown>;
};

// The tier exclusion lists live in tier-exclusions.js (one definition, also read
// by the free public comment to tell a by-design deferral from a gap).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { tierExcludedModules } = require("./tier-exclusions") as {
  tierExcludedModules: (tier: string) => string[];
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { isPaidRun } = require("./server-spend-guard") as { isPaidRun: () => boolean };
type EngineSpendDecision = {
  allowAiKey: boolean; guarded: boolean; blockedByCeiling: boolean; reason: string;
  notCheckedCode: string | null; notCheckedReason: string | null;
  spentMicros: number; ceilingMicros: number | null; reservation: Record<string, unknown> | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { decideEngineAiKeyAccess, settleEngineAiSpend, annotateBudgetBlockedModule, annotateBudgetBlockedModules, annotateBudgetBlockedFindings } = require("./engine-spend-guard") as {
  decideEngineAiKeyAccess: (opts: { tier: string; modules?: string[]; paidRun?: boolean; repo?: string }) => Promise<EngineSpendDecision>;
  settleEngineAiSpend: (opts: { guardDecision: EngineSpendDecision; cliResult: Record<string, unknown> | null; owner: string; repo: string; tier: string; releaseReason?: string }) => Promise<Record<string, unknown>>;
  annotateBudgetBlockedModule: (m: ModuleResultEnvelope, guardDecision: EngineSpendDecision) => ModuleResultEnvelope;
  annotateBudgetBlockedModules: (modules: ModuleResultEnvelope[], guardDecision: EngineSpendDecision) => ModuleResultEnvelope[];
  annotateBudgetBlockedFindings: (findings: RankedFinding[], guardDecision: EngineSpendDecision) => RankedFinding[];
};

export const CLI_ENGINE_TIERS: ReadonlySet<string> = new Set(["quick", "deterministic", "full", "scan_fix", "nuclear"]);

interface EngineDispatchInput {
  tier: string;
  owner: string;
  repo: string;
  files: string[];
  fileContents: RepoFile[];
  token?: string;
  /** The CLI engine stops starting modules past this and reports them not
   *  checked (PARTIAL / NOT_CHECKED, GT-3.12): every caller renders that. */
  deadlineMs?: number;
  /** Called as each module finishes, with the envelope the result will
   *  carry — the /playground stream's progress events. Either engine calls
   *  it; a throwing callback never stops the scan. */
  onModuleEnd?: (module: ModuleResultEnvelope) => void;
  /** Whether the scan believes the repository's own committed softening
   *  (GT-F.93, src/core/trust-context.js). Absent = the enclosing
   *  `runWithTrust` scope, else trusted: the hosted worker's owner gate. A
   *  public grade or page about someone else's repository passes "untrusted"
   *  (GT-F.105, GT-D.8). */
  trust?: "trusted" | "untrusted";
  /** Run ONLY these engine modules (a module-scoped scan, e.g. the forensic
   *  API). Absent = the tier's suite, unchanged. Never falls back to the
   *  in-memory runTier: a different engine's answer is not this question's. */
  modules?: string[];
  /** Licensed modules this run holds the entitlement for (ADR-011). Absent =
   *  derived from the tier (licensed-entitlement.js): Full and above yes,
   *  Quick and the free public-repo comment no. A licensed module not listed
   *  is reported NOT CHECKED by the runner, never passed. */
  licensedModules?: string[];
  packEntitlements?: { status: string; entitlements: string[]; packIds?: string[]; reason?: string | null };
  /** What the file loader knows about this tree: `truncated` when a cap stopped the read. The
   *  dispatcher completes the fact from `files` (the whole tree the loader listed) and
   *  `fileContents` (what it handed over) and gives it to the engine (src/core/tree-coverage.js):
   *  an "X is absent" check is NOT CHECKED on a truncated tree, and for a file the tree lists but
   *  the loader dropped (lockfiles, bundles, source maps). Absent = the caller makes no claim. */
  coverage?: { truncated: boolean; unreadWhy?: import("./gluecron-client").UnreadWhy }; // retired-ok: compatibility file name
  /** ADR-020: run the engine's diff mode over these changed files (and their one-hop neighbours). Absent = a full scan. */
  diffScope?: { base: string; changed: string[] };
  /** A visitor's free scan (preview, playground): may use every engine slot. Absent = a queue or paid scan, which
   *  stops one slot short so a visitor never waits behind it (scan-memory-budget.js laneChildLimit). */
  interactive?: boolean;
}

export interface RankedFinding {
  id: string;
  module: string;
  rule: string;
  severity: "error" | "warning" | "info";
  confidence: number;
  blocking: boolean;
  /** move 14: "model" when a model's judgment produced it (labelled on the PR comment) */
  verdictSource?: "deterministic" | "model";
  file: string | null;
  line: number | null;
  message: string;
  suggestion: string | null;
  class: string | null;
  duplicateOf: string | null;
}

export interface FindingSummary {
  total: number;
  blocking: number;
  softErrors: number;
  warnings: number;
  info: number;
  duplicatesCollapsed: number;
  hiddenLowConfidence: number;
}

/** Why a BLOCKED run blocked (src/core/root-cause.js, made hosted-true by cli-engine-runner). */
export interface RootCause {
  why: string;
  since: { sha: string | null; subject: string | null; author: string | null; date: string | null };
  sinceText: string;
  replay: string;
}

interface EngineDispatchResult {
  modules: ModuleResultEnvelope[];
  totalIssues: number;
  engineUsed: "cli" | "runTier";
  engineMeta?: Record<string, unknown>;
  /** ranked + deduped (CLI engine only; the in-memory runTier has no registry) */
  findings?: RankedFinding[];
  findingSummary?: FindingSummary | null;
  /** CLI engine, BLOCKED runs only */
  rootCause?: RootCause | null;
}

interface CliEngineRunner {
  runFullEngineInChild: (opts: {
    allowAiKey?: boolean;
    fileContents: RepoFile[];
    suite: string;
    deadlineMs?: number;
    skipModules?: string[];
    onModuleEnd?: (module: ModuleResultEnvelope) => void;
    trust?: "trusted" | "untrusted";
    modules?: string[];
    licensedModules?: string[];
    coverage?: { truncated: boolean; filesAnalysed: number; filesInRepo: number; treePaths: string[]; unreadReasons?: Record<string, string> };
    diffScope?: { base: string; changed: string[] };
    interactive?: boolean;
  }) => Promise<{
    modules: ModuleResultEnvelope[];
    totalIssues: number;
    duration: number;
    engine: string;
    engineMeta?: Record<string, unknown>;
    findings?: RankedFinding[];
    findingSummary?: FindingSummary | null;
    rootCause?: RootCause | null;
  }>;
}

function engineSuiteForTier(tier: string): string {
  // "scan_fix" is a pricing tier with no matching engine suite — getSuite()
  // silently falls back to the smaller "standard" suite for unknown names,
  // which once gave a $199 customer a SHALLOWER scan than a $99 one.
  if (tier === "nuclear") return "nuclear";
  if (tier === "quick") return "quick";
  return "full";
}

/**
 * The modules a tier is SOLD as, from the checkout tier table (one
 * definition, imported): "syntax, dependencies, secrets, codeQuality" for Quick.
 * `null` for tiers sold as "all-applicable" — the suite decides.
 */
function tierModuleAllowList(tier: string): string[] | null {
  const spec = TIERS[tier]?.modules;
  if (!spec || spec.startsWith("all-")) return null;
  return spec.split(",").map((s) => s.trim()).filter(Boolean);
}

/** The engine's own suite table (src/core/config.js), or null off-engine. */
function engineSuite(name: string): string[] | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { loadSuites } = require("./module-suites") as { loadSuites: () => Record<string, string[]> | null };
    const suites = loadSuites();
    return suites && Array.isArray(suites[name]) ? suites[name] : null;
  } catch {
    return null;
  }
}

function skipModulesForTier(tier: string): string[] {
  if (tier === "quick") {
    // The engine's quick suite is wider than the four modules the $29 tier
    // is sold as. What a tier includes is a pricing decision (Boss Rule #3),
    // so the engine runs exactly the advertised modules: everything else in
    // the suite is skipped. Widen TIERS.quick.modules and this follows.
    const allow = tierModuleAllowList("quick");
    const suite = engineSuite("quick");
    if (!allow || !suite) return [];
    const keep = new Set(allow);
    return suite.filter((m) => !keep.has(m));
  }
  return tierExcludedModules(tier);
}

/**
 * The modules the HOSTED engine will actually run for a tier: the suite,
 * minus the tier's skip list, minus the modules the host refuses to execute
 * (cli-engine-runner.js HOSTED_UNSAFE_MODULES). Rendered by the preview
 * page and GET /api/scan/preview so the copy cannot drift from the run.
 * `null` when the engine is not on disk.
 */
export function hostedModulesForTier(tier: string): string[] | null {
  const suite = engineSuite(engineSuiteForTier(tier));
  if (!suite) return null;
  let unsafe: Set<string>;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { HOSTED_UNSAFE_MODULES } = require("./cli-engine-runner") as { HOSTED_UNSAFE_MODULES: string[] };
    unsafe = new Set(HOSTED_UNSAFE_MODULES);
  } catch {
    unsafe = new Set();
  }
  const skip = new Set(skipModulesForTier(tier));
  return suite.filter((m) => !skip.has(m) && !unsafe.has(m));
}

/**
 * Run the engine for a tier. A Merjax archive keeps the repository's text in an on-disk spool, not in this process's
 * heap (snapshot-spool.js): this run is the end of the files' life, so whatever spool they were read from is removed
 * when it returns, whatever it returns.
 */
export async function runEngineForTier(input: EngineDispatchInput): Promise<EngineDispatchResult> {
  try {
    return await runEngineForTierInner(input);
  } finally {
    releaseSpoolsOf(input.fileContents);
  }
}

async function runEngineForTierInner(input: EngineDispatchInput): Promise<EngineDispatchResult> {
  const { tier, owner, repo, files, fileContents, token, deadlineMs, onModuleEnd, trust, modules } = input;
  const licensedModules = Array.isArray(input.licensedModules) ? input.licensedModules : licensedModulesForTier(tier);
  // A progress listener that throws must not take the scan down with it.
  const notify = onModuleEnd
    ? (m: ModuleResultEnvelope) => {
        try { onModuleEnd(m); } catch { /* error-ok — the caller's progress hook failing is not a failed scan */ }
      }
    : undefined;
  const cliEnabled = process.env.GATETEST_DISABLE_CLI_ENGINE !== "1" && CLI_ENGINE_TIERS.has(tier);

  if (modules && !cliEnabled) {
    return {
      modules: [],
      totalIssues: 0,
      engineUsed: "cli",
      engineMeta: { error: "module-scoped scan needs the CLI engine, which is disabled or not available for this tier", modulesRequested: modules, modulesRan: [], modulesNotChecked: modules },
    };
  }

  if (cliEnabled) {
    // GT-F.104: gate server-key AI access under the daily ceiling before spawning the engine child,
    // and settle actual AI spend (or release any held reservation) in `finally`.
    const spendDecision = await decideEngineAiKeyAccess({ tier, modules, paidRun: isPaidRun(), repo: `${owner}/${repo}` });
    const streamNotify = notify ? (m: ModuleResultEnvelope) => notify(annotateBudgetBlockedModule(m, spendDecision)) : undefined;
    let cliResultForSettlement: Record<string, unknown> | null = null;
    let releaseReason = "no-ai-spend";
    try {
      // The engine runs in a child PROCESS with its own heap limit and a minimal environment (cli-engine-runner.js
      // runFullEngineInChild): a scan can neither hold the web process's event loop nor abort the process, and
      // this process NEVER runs the engine itself, whatever happens to the child (see engineNotChecked below).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { runFullEngineInChild: runFullEngine } = require("./cli-engine-runner") as CliEngineRunner;
      const cliResult = await runFullEngine({
        // The child gets the AI key only for AI-capable tiers when paid or within the daily server-key ceiling.
        allowAiKey: spendDecision.allowAiKey,
        fileContents,
        suite: engineSuiteForTier(tier),
        deadlineMs,
        skipModules: skipModulesForTier(tier),
        interactive: input.interactive === true,
        onModuleEnd: streamNotify,
        trust,
        licensedModules,
        ...(input.coverage
          ? { coverage: { truncated: input.coverage.truncated === true, filesAnalysed: fileContents.length, filesInRepo: files.length, treePaths: files, unreadReasons: unreadLockfiles.unreadLockfileReasons(files, fileContents, input.coverage) } }
          : {}),
        ...(modules ? { modules } : {}),
        ...(input.diffScope && !modules ? { diffScope: input.diffScope } : {}),
      });
      cliResultForSettlement = cliResult as unknown as Record<string, unknown>;
      // A run the time budget stopped before ANY module started is not a crash:
      // it has no modules because it never started them, and the engine said so
      // (`engineMeta.gateStatus === "NOT_CHECKED"`, GT-3.12). It is returned as it is: zero modules, not checked.
      const budgetNotChecked =
        cliResult.modules.length === 0 && cliResult.engineMeta?.gateStatus === "NOT_CHECKED";
      if (budgetNotChecked) {
        // eslint-disable-next-line no-console
        console.warn(`[engine-dispatch] not checked: the time budget ended before any module started for ${owner}/${repo} (${tier}, ${input.interactive === true ? "interactive" : "queue"})`);
      }
      if (cliResult.modules.length > 0 || budgetNotChecked || modules) {
        const resultModules = annotateBudgetBlockedModules(cliResult.modules, spendDecision);
        const resultFindings = annotateBudgetBlockedFindings(cliResult.findings || [], spendDecision);
        const aiSpendMeta = spendDecision.blockedByCeiling
          ? { aiSpendGuard: { allowed: false, reason: spendDecision.reason, code: spendDecision.notCheckedCode, notCheckedReason: spendDecision.notCheckedReason } }
          : {};
        return {
          modules: resultModules,
          totalIssues: cliResult.totalIssues,
          engineUsed: "cli",
          engineMeta: { ...(cliResult.engineMeta || {}), ...entitlementMeta(tier, licensedModules, { packEntitlements: input.packEntitlements }), ...aiSpendMeta, tier },
          findings: resultFindings,
          findingSummary: cliResult.findingSummary || null,
          rootCause: cliResult.rootCause || null,
        };
      }
      // eslint-disable-next-line no-console
      console.warn(`[engine-dispatch] CLI engine returned 0 modules for ${owner}/${repo} (${tier})`, cliResult.engineMeta || {});
      return engineNotChecked("engine:crashed", String(cliResult.engineMeta?.error || "the engine returned no modules"), tier, modules);
    } catch (err) { // error-ok — never run the same input on the web heap: every child failure is answered "not checked" with its reason (the queue retries only the transient ones)
      releaseReason = "engine-failed";
      const reason = (err as { engineReason?: unknown } | null)?.engineReason;
      const known = typeof reason === "string" && reason in ENGINE_REASONS ? reason : "engine:crashed";
      const why = String((err as { threadKilled?: unknown } | null)?.threadKilled || (err instanceof Error ? err.message : err));
      // eslint-disable-next-line no-console
      console.error(`[engine-dispatch] CLI engine did not finish for ${owner}/${repo} (${tier}): ${known}: ${redactForLog(why)}`);
      const e = err as { inFlightModule?: { name?: unknown } | null; childHeapMb?: unknown } | null;
      const stop = {
        ...(typeof e?.inFlightModule?.name === "string" ? { inFlightModule: { name: e.inFlightModule.name } } : {}),
        ...(typeof e?.childHeapMb === "number" ? { childHeapMb: e.childHeapMb } : {}),
      };
      return engineNotChecked(known, why, tier, modules, stop);
    } finally {
      await settleEngineAiSpend({
        guardDecision: spendDecision,
        cliResult: cliResultForSettlement,
        owner,
        repo,
        tier,
        releaseReason,
      });
    }
  }

  const fallback = await runTier(tier, { owner, repo, files, fileContents, token, deadlineMs }, notify);
  return {
    modules: fallback.modules,
    totalIssues: fallback.totalIssues,
    engineUsed: "runTier",
  };
}

/**
 * A hosted engine run that did not finish, answered as NOT CHECKED with its reason (scan-memory-budget.js
 * ENGINE_REASONS). Never a run in this process: the input that ended a child is the input that would end the web
 * server. The executor turns `engineReason` into a notChecked result; the queue retries only the transient reasons.
 */
function engineNotChecked(reason: string, why: string, tier: string, modules?: string[], stop: Record<string, unknown> = {}): EngineDispatchResult {
  return {
    modules: [],
    totalIssues: 0,
    engineUsed: "cli",
    engineMeta: {
      ...stop,
      thread: "killed",
      threadKilled: why,
      engineReason: reason,
      ...(reason === OUT_OF_MEMORY_NOT_CHECKED ? { outOfMemory: true } : {}),
      gateStatus: "NOT_CHECKED",
      notCheckedReason: reason,
      error: ENGINE_REASONS[reason].text,
      tier,
      ...(modules ? { modulesRequested: modules, modulesRan: [], modulesNotChecked: modules } : {}),
    },
  };
}
