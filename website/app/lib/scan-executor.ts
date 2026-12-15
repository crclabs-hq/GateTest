/**
 * Scan executor — shared scan-runner used by the webhook async handler.
 *
 * Delegates the actual module execution to the unified module registry in
 * app/lib/scan-modules — the same code path that /api/scan/run uses. That
 * way there's exactly one place where modules are defined and honesty
 * rules (real work or honest skip) are enforced.
 *
 * Idempotency: the caller passes a jobId (derived from the Stripe session id)
 * and we check whether the payment intent metadata already records this job
 * before capturing/cancelling. This guarantees a Stripe webhook retry cannot
 * double-capture a customer.
 */

import https from "https";
import { getDb } from "./db";
import { loadRepoFiles, loadGitlabRepoFiles, resolveRepoAuth, isRepoNotFound, isGitHostReadError, withoutServerCredential, fetchCommitParents, fetchCommitOnBranch, gluecronApi, readCappedText, RESPONSE_TOO_LARGE } from "./gluecron-client"; // retired-ok: compatibility identifier
import { type RepoFile, TIERS } from "./scan-modules";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const doorGate = () => require("./merjax-door-gate") as typeof import("./merjax-door-gate"), freeSuiteReadOptions = () => doorGate().freeSuiteReadOptions(); // loaded on first use: paid jobs never need it
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ENGINE_REASONS } = require("./scan-memory-budget") as { ENGINE_REASONS: Record<string, { terminal: boolean; text: string }> };
import { runEngineForTier, CLI_ENGINE_TIERS, type RankedFinding, type FindingSummary, type RootCause } from "./scan-engine-dispatch";
import { changedLines, lineInChange, renameSources } from "./changed-lines";
import { planDiffScope, baseForMergeHead, mergedInParent, BASE_SOURCES } from "./diff-scope";
import { resolveHostedPrCompare, applyHostedPrCompare } from "./pr-diff-scope-host";
import { HOSTED_SCAN_BUDGET_MS, HOSTED_LOAD_ALLOWANCE_MS } from "./scan-queue-store";
import { hostedEngineBudget, getHostedScanBudgetMs, normalizeExecutorTier } from "./hosted-budget";
import { readBlob } from "./gluecron-client";
import { customerFailure, customerReason } from "./not-checked-copy";
import { coverageFieldsOf } from "../../../src/core/coverage-reason";
import { bytesOf, meterFieldsOf } from "./scan-worker-meter";
import { loggedFailure } from "./api-error";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseHostedRepoUrl } = require("./repo-url") as {
  parseHostedRepoUrl: (raw: unknown) => { host: "github" | "gluecron"; owner: string; repo: string } | null;
};

// A paid scan is claimed once per checkout session (paid-session-claims.js), and its
// repository is read with the App installation or anonymously, never the server's own token.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const paidClaims = require("./paid-session-claims") as {
  claim: (sql: unknown, p: { sessionId: string; kind: "scan"; targetKey: string; tier: string }) => Promise<{ state: string; reason?: string }>;
  complete: (sql: unknown, p: { sessionId: string; kind: "scan" }) => Promise<boolean>;
  release: (sql: unknown, p: { sessionId: string; kind: "scan"; countAttempt?: boolean }) => Promise<boolean>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { decidePaidSession } = require("./paid-session") as {
  decidePaidSession: (p: { capability: string; session: { paid: boolean; tier: string; repoUrl: string }; target: { repoUrl: string } }) => { ok: true; targetKey: string } | { ok: false; reason: string };
};

// The bounded read of changed files over the per-file limit (oversize-read.js, the one home of its limits).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { readOversizeChanged, OVERSIZE_READ_MAX_RESPONSE_BYTES } = require("./oversize-read") as {
  readOversizeChanged: (
    candidates: Array<{ path: string; headSize: number; baseSize?: number }>,
    read: (path: string, side: "head" | "base") => Promise<{ state: string; content: string; status?: number | string | null }>,
  ) => Promise<{ read: Map<string, { content: string; baseContent?: string }>; unread: Map<string, string>; baseUnread: Map<string, string> }>;
  OVERSIZE_READ_MAX_RESPONSE_BYTES: number;
};
// The verdict and budget numbers a paid scan stores as payment-intent metadata
// (GT-3.12), from the one definition in gate-verdict.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { gateMetadataParams, completedModulesOf } = require("./gate-verdict") as {
  gateMetadataParams: (engineMeta: unknown, modules?: unknown[]) => Record<string, string>;
  completedModulesOf: (r: unknown, total: number) => number;
};

const KNOWN_TIERS = new Set(Object.keys(TIERS));
const resolveExecutorTier = (tier: string): string => { const m = normalizeExecutorTier(tier, ""); return KNOWN_TIERS.has(m) ? m : (KNOWN_TIERS.has(tier) ? tier : "quick"); };

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";
/** In-memory quick tier: a small, fast sample is the point (free funnel). */
const QUICK_MAX_FILES = 60;
/** CLI-engine tiers: the whole repo, bounded by the engine's own budget. */
const ENGINE_MAX_FILES = 4000;
/** Wall-clock budget for one hosted engine run (worker tick / Stripe job).
 *  One definition with the queue's stuck threshold (scan-queue-store.js
 *  STUCK_RUNNING_MINUTES is derived from it): a slow scan is never reclaimed. */
export const ENGINE_TIME_BUDGET_MS: number = HOSTED_SCAN_BUDGET_MS;

/** Files that must be present for monorepo/workspace discovery and the
 *  modules that read conventions — loaded first when any cap applies. */
const PRIORITY_FILES = new Set([
  "package.json", "pnpm-workspace.yaml", "pnpm-workspace.yml", "lerna.json",
  "tsconfig.json", ".gatetest.json", ".gatetestignore", "pyproject.toml",
  "go.mod", "Cargo.toml", "Gemfile", "composer.json", "pom.xml", "build.gradle",
]);
const prioritizeManifest = (p: string): boolean => PRIORITY_FILES.has(p.split("/").pop() ?? "");

/** Read headroom when a base is known: the cap is applied after the change set is known, so the
 *  files the change touched are never the ones a capped read leaves out. */
const WIDE_MAX_FILES = ENGINE_MAX_FILES + 2000;

/**
 * Order loaded files manifests first, then the changed paths, then the rest (each group in its
 * loaded order), and keep the first `cap`. `changedBeyondCap` counts changed paths that did not fit.
 * One definition of the capped-read priority; with no changed set the order is the loader's own.
 */
/**
 * Changed paths (digest differs, or new) whose text a read did not keep, per side: the head text of a changed
 * path, and the base text of a changed path that existed before. `limit` bounds the head set (the scan cannot
 * read more than its cap anyway); the base set follows the head set. Deterministic: the head digest map's order.
 */
export function missingChangedText(
  headD: ReadonlyMap<string, string>,
  baseD: ReadonlyMap<string, string>,
  headContentOf: (p: string) => string | undefined,
  baseContentOf: (p: string) => string | undefined,
  loadedHead: ReadonlyArray<{ path: string }>,
  limit: number,
): { head: Set<string>; base: Set<string> } {
  const have = new Set(loadedHead.map((f) => f.path));
  const head = new Set<string>();
  const base = new Set<string>();
  for (const [p, d] of headD) {
    if (baseD.get(p) === d || head.size >= limit) continue;
    if (!have.has(p) && headContentOf(p) === undefined) head.add(p);
    if (baseD.has(p) && baseContentOf(p) === undefined) base.add(p);
  }
  return { head, base };
}

export function capChangedFirst(
  contents: Array<{ path: string; content: string }>,
  changed: ReadonlySet<string> | null,
  cap: number,
): { kept: Array<{ path: string; content: string }>; changedBeyondCap: number; unreadPaths: string[] } {
  if (!changed || contents.length <= cap) {
    return { kept: contents.slice(0, cap), changedBeyondCap: 0, unreadPaths: [] };
  }
  const groups: Array<Array<{ path: string; content: string }>> = [[], [], []];
  for (const f of contents) groups[prioritizeManifest(f.path) ? 0 : changed.has(f.path) ? 1 : 2].push(f);
  const kept = [...groups[0], ...groups[1], ...groups[2]].slice(0, cap);
  const keptPaths = new Set(kept.map((f) => f.path));
  const unreadPaths: string[] = [];
  for (const p of changed) if (!keptPaths.has(p)) unreadPaths.push(p);
  unreadPaths.sort();
  return { kept, changedBeyondCap: unreadPaths.length, unreadPaths };
}

/** `{reason: count}` over every changed path that stayed unread; a path with no recorded reason hit the file cap. */
function unreadByReason(unread: string[], reasons: Map<string, string>, beyondCap: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of unread) { const r = reasons.get(p) ?? "file-cap"; out[r] = (out[r] ?? 0) + 1; }
  if (beyondCap.length > 0) out["file-cap"] = (out["file-cap"] ?? 0) + beyondCap.length;
  return out;
}

/**
 * A capped tree's changed set, from the change's own path list as the host gave it (KI 178). The
 * digest compare cannot answer when the head read was cut at the wide cap; the host's list can: a listed
 * path that is in the head tree must have been read (else it is named as not read, never narrowed past),
 * and one absent from the head tree was deleted. Unread unchanged files do not matter: they stay "not read".
 */
export function changedSetFromHostList(hostPaths: readonly string[], headTree: readonly string[], readPaths: readonly string[]): { read: string[]; unread: string[]; deleted: string[] } {
  const inTree = new Set(headTree), wasRead = new Set(readPaths);
  const read: string[] = [], unread: string[] = [], deleted: string[] = [];
  for (const p of new Set(hostPaths)) {
    if (!inTree.has(p)) deleted.push(p);
    else if (wasRead.has(p)) read.push(p);
    else unread.push(p);
  }
  return { read: read.sort(), unread: unread.sort(), deleted: deleted.sort() };
}

interface ScanModuleResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  checks: number;
  issues: number;
  duration: number;
  details?: string[];
  skipped?: string;
  /** Real USD cost incurred running this module (e.g. aiReview's Claude spend). Omitted/0 for free modules. */
  costUsd?: number;
  /** Token counts behind costUsd, when the provider reported them (usage meter). */
  tokensIn?: number;
  tokensOut?: number;
  /** On a module the time budget never started (`skipped` = BUDGET_SKIP_REASON): the budget in seconds. */
  budgetSeconds?: number;
}

export interface ScanResult {
  status: "complete" | "failed";
  modules: ScanModuleResult[];
  totalModules: number;
  completedModules: number;
  totalIssues: number;
  totalFixed: number;
  duration: number;
  authSource?: string | null;
  error?: string;
  /** set when the target could honestly not be checked (Doctrine #1's third
   *  state) rather than failed/retried — e.g. a gitlab.com project that is
   *  private, missing, or otherwise inaccessible without a credential we
   *  don't hold. The caller (runApiHostJob in scan-worker.js) reports this
   *  via markNotChecked instead of markFailed/retry. */
  notChecked?: boolean;
  notCheckedReason?: string;
  /** honesty fields — how much of the repo the engine actually saw */
  filesAnalysed?: number;
  filesInRepo?: number;
  bytesAnalysed?: number; // UTF-8 bytes handed to the engine (GT-4.6 meter size input)
  coverageTruncated?: boolean;
  /** why the read was partial (coverage-reason.js: always set with coverageTruncated); kind is the machine-readable cause */
  coverageReason?: string | null; coverageReasonKind?: string | null;
  /** files the host refused or failed to serve (429 / 5xx / network): unread, not absent. gate-verdict.js reads it so the scan is partial / not checked, never passed. */
  readCoverage?: { intended: number; unread: number; statuses: Record<string, number>; unreadPaths: string[] } | null;
  engine?: "cli" | "runTier";
  /** ranked + cross-module-deduped findings (CLI engine tiers) */
  findings?: Array<RankedFinding & { inDiff?: boolean; inChangedFile?: boolean }>;
  findingSummary?: FindingSummary | null;
  /** why a BLOCKED CLI-engine run blocked — rendered on the hosted PR comment */
  rootCause?: RootCause | null;
  /** the engine's own verdict + what it held back: `gateStatus`, `deferred`
   *  and `budget` (the scan-time cut). gate-verdict.js reads it so a cut-short
   *  run is reported partial / not checked, never passed (GT-3.12). */
  engineMeta?: Record<string, unknown>;
  /** number of files this push/PR changed vs baseRef (null = no base known) */
  changedFiles?: number | null;
  /** true: a base was known and every changed path was loaded; false: a base was known and at least one changed path was not; null: no base (or no usable one) */
  changedAllRead?: boolean | null;
  /** set only when changedAllRead is false: how many changed paths were not read (null = unknowable, the head read was cut at the wide cap) and up to 20 of them, sorted */
  changedUnread?: { count: number | null; paths: string[]; byReason?: Record<string, number> };
  /** oversize changed files that were read but whose base version was not: judged as wholly changed; said by gate-verdict.js `baseUnreadOf` */
  baseUnread?: { count: number; paths: string[] };
  /** true only on an engine-tier pull-request scan whose changed set could not be established (`changedAllRead` null): gate-verdict.js reads it as not judged, never a pass */
  changedSetUnknown?: boolean;
  /** listed files never read, split by the reader's reason (null when every listed file was read, or the read does not record it); said on every report surface by gate-verdict.js `unreadFilesOf` */
  unreadFiles?: { binary: number; oversize: number; unspecified: number } | null;
  baseRef?: string | null;
}

function stripeApi(
  method: string,
  path: string,
  body?: string
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const options: https.RequestOptions = {
      hostname: "api.stripe.com",
      port: 443,
      path,
      method,
      headers: {
        Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    };
    if (body) {
      options.headers = {
        ...options.headers,
        "Content-Length": String(Buffer.byteLength(body)),
      };
    }
    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
        } catch {
          resolve({});
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error("Stripe request timed out"));
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * A module-scoped scan whose engine could not run is a failed scan carrying
 * the reason, never a "complete" one with zero modules (Doctrine #1).
 */
function scopedEngineFailure(requested: string[] | undefined, engineMeta?: Record<string, unknown>): string | null {
  if (!requested || !engineMeta || !engineMeta.error) return null;
  return `module-scoped scan could not run (${String(engineMeta.error)}); not checked: ${requested.join(", ")}`;
}

function emptyResult(startTime: number, error: string, authSource?: string | null): ScanResult {
  // `error` here is the composed internal text (typed git-host messages plus sometimes a library's detail). Every
  // customer-visible reader routes it: the stored summary below, the dashboard and /api/scan/status
  // (customerScanSummary), the PR comment and commit status (customerReason), the public API bodies.
  return {
    status: "failed",
    modules: [],
    totalModules: 0,
    completedModules: 0,
    totalIssues: 0,
    totalFixed: 0,
    duration: Date.now() - startTime,
    authSource: authSource ?? null,
    error,
  };
}

/**
 * The hosted engine did not finish (scan-engine-dispatch.ts engineNotChecked): not checked, said so with the authored
 * reason, never a pass and never a finding. A reason retrying cannot change (out of memory, result too large, time
 * budget, box memory budget) is marked notChecked, which the queue treats as terminal; a transient one (the child
 * could not start, crashed) keeps its reason on a failed result so the queue's normal attempts retry it.
 */
function engineNotCheckedResult(startTime: number, engineMeta: Record<string, unknown> | undefined, authSource?: string | null): ScanResult | null {
  if (!engineMeta || typeof engineMeta.engineReason !== "string") return null;
  const reason = engineMeta.engineReason;
  const result: ScanResult = { ...emptyResult(startTime, String(engineMeta.error), authSource), notCheckedReason: reason, engineMeta };
  if (ENGINE_REASONS[reason]?.terminal) result.notChecked = true;
  return result;
}

/**
 * Execute a scan from directly-provided files (no GitHub fetch).
 * Used by platforms like Zoobicon that POST file contents to the API.
 */
export async function runScanDirect(
  files: RepoFile[],
  tier: string,
  projectName?: string
): Promise<ScanResult> {
  const startTime = Date.now();

  if (!files || files.length === 0) {
    return emptyResult(startTime, "No files provided");
  }

  const normalisedTier = resolveExecutorTier(tier);
  const capped = files.slice(0, CLI_ENGINE_TIERS.has(normalisedTier) ? ENGINE_MAX_FILES : QUICK_MAX_FILES);
  const filePaths = capped.map((f) => f.path);

  const { modules, totalIssues, engineUsed, engineMeta } = await runEngineForTier({
    tier: normalisedTier,
    owner: projectName || "direct",
    repo: projectName || "upload",
    files: filePaths,
    fileContents: capped,
    deadlineMs: startTime + getHostedScanBudgetMs(normalisedTier),
  });
  const engineStopped = engineNotCheckedResult(startTime, engineMeta, "direct");
  if (engineStopped) return engineStopped;

  return {
    status: "complete",
    modules,
    totalModules: modules.length,
    completedModules: completedModulesOf({ modules }, modules.length),
    totalIssues,
    totalFixed: 0,
    duration: Date.now() - startTime,
    authSource: "direct",
    // Which engine ran and its verdict / budget cut, so a Mode B response says
    // `engine` and an honest `partial`, the same as a repo scan (GT-3.12).
    engine: engineUsed,
    engineMeta,
  };
}

// gitlab.com — recognised as a git URL since #599 (scan-worker.js's
// isGitRepoUrl) but never fetched until now. Host detection is by hostname
// SEGMENT, not substring: anchored right after the optional "www.", so
// "gitlab.com.evil.example" and "notgitlab.com" both miss it, matching the
// same discipline isGitRepoUrl already applies (Doctrine #5).
const GITLAB_URL_RE = /^https?:\/\/(?:www\.)?gitlab\.com\/([^?#]+)/i;

/**
 * Execute a gitlab.com scan — public projects only, unauthenticated
 * (gluecron-client.ts's loadGitlabRepoFiles). `projectPath` may include
 * subgroups ("group/subgroup/project"); that's exactly why gitlab.com gets
 * its own branch instead of reusing the owner/repo regexes below, which
 * only ever capture two path segments.
 *
 * A project that is private, missing, or otherwise inaccessible without a
 * credential we don't hold (401/403/404) is reported `notChecked` —
 * Doctrine #1's third state — rather than `failed`, so the caller
 * (runApiHostJob in scan-worker.js) marks the queue row `not_checked` with
 * reason `gitlab:not-accessible` instead of retrying/dead-lettering a
 * target that will fail identically forever. Any other failure (network,
 * timeout, decompression) is a normal failed result and gets the same
 * retry/terminal classification any other host's scan does.
 */
async function runGitlabScan(
  projectPath: string, ref: string, tier: string, startTime: number,
  scopedModules?: string[], trust?: "trusted" | "untrusted",
): Promise<ScanResult> {
  const normalisedTier = resolveExecutorTier(tier);
  const engineTier = CLI_ENGINE_TIERS.has(normalisedTier);
  const deadlineMs = startTime + getHostedScanBudgetMs(normalisedTier);

  let loaded;
  try {
    loaded = await loadGitlabRepoFiles(projectPath, ref, {
      maxFiles: engineTier ? ENGINE_MAX_FILES : QUICK_MAX_FILES,
      prioritize: prioritizeManifest,
    });
  } catch (err) {
    const httpStatus = (err as { httpStatus?: number } | null)?.httpStatus;
    const result = emptyResult(
      startTime,
      `Cannot access gitlab.com/${projectPath} (${err instanceof Error ? err.message : "archive read failed"})`,
      "gitlab"
    );
    if (httpStatus === 401 || httpStatus === 403 || httpStatus === 404) {
      result.notChecked = true;
      result.notCheckedReason = "gitlab:not-accessible";
    }
    return result;
  }

  const { paths: files, fileContents } = loaded;
  if (files.length === 0) {
    return emptyResult(startTime, `Cannot access gitlab.com/${projectPath} — empty tree returned`, "gitlab");
  }
  if (loaded.warning) {
    console.warn(`[scan-executor] gitlab.com/${projectPath}: ${loaded.warning}`);
  }

  // owner/repo here are labels only (temp-workspace naming, log lines) —
  // the CLI engine never re-fetches by them. The full path (with any
  // subgroups) is preserved as `repo` so logs still show the real project.
  const segments = projectPath.split("/");
  const owner = segments[0];
  const repo = segments.slice(1).join("/") || segments[0];

  const bytesAnalysed = bytesOf(fileContents); // before the engine: runEngineForTier disposes the spool
  const { modules, totalIssues, engineUsed, findings, findingSummary, rootCause, engineMeta } = await runEngineForTier({
    tier: normalisedTier,
    owner,
    repo,
    files,
    fileContents,
    deadlineMs,
    coverage: { truncated: loaded.truncated, unreadWhy: loaded.unreadWhy },
    trust,
    ...(scopedModules ? { modules: scopedModules } : {}),
  });
  const engineStopped = engineNotCheckedResult(startTime, engineMeta, "gitlab");
  if (engineStopped) return engineStopped;
  const scopedFailure = scopedEngineFailure(scopedModules, engineMeta);
  if (scopedFailure) return { ...emptyResult(startTime, scopedFailure, "gitlab"), engineMeta };

  return {
    status: "complete",
    modules,
    totalModules: modules.length,
    completedModules: completedModulesOf({ modules }, modules.length),
    totalIssues,
    totalFixed: 0,
    duration: Date.now() - startTime,
    authSource: "gitlab",
    filesAnalysed: fileContents.length,
    bytesAnalysed,
    filesInRepo: files.length,
    ...coverageFieldsOf(loaded, { filesAnalysed: fileContents.length, filesInRepo: files.length, cap: engineTier ? ENGINE_MAX_FILES : QUICK_MAX_FILES }),
    engine: engineUsed,
    findings,
    findingSummary,
    rootCause: rootCause ?? null,
    engineMeta,
    changedFiles: null,
    changedAllRead: null,
    baseRef: null,
  };
}

/** Execute the scan for a repo + tier. Returns a ScanResult (never throws). */
export async function runScan(
  repoUrl: string,
  tier: string,
  opts: { ref?: string; branchRef?: string; baseRef?: string; changedPaths?: string[]; diffScope?: { eligible: boolean; decidedBy?: string }; rebase?: { baseSource: string; defaultBranch: string }; trust?: "trusted" | "untrusted"; modules?: string[]; licensedModules?: string[]; packEntitlements?: { status: string; entitlements: string[]; packIds?: string[]; reason?: string | null }; publicMerjax?: boolean; gatePublicMerjax?: boolean; freeSuite?: boolean; credential?: { token: string | null; source: string; error?: string } } = {}
): Promise<ScanResult> {
  const startTime = Date.now();
  // Scan the commit that was pushed, not whatever HEAD is by then: a status on SHA X must describe SHA X.
  let ref = opts.ref && /^[A-Za-z0-9._\/-]+$/.test(opts.ref) ? opts.ref : "HEAD";
  let baseRef = opts.baseRef && /^[0-9a-f]{40}$/i.test(opts.baseRef) && opts.baseRef !== ref ? opts.baseRef : null;

  // gitlab.com is checked BEFORE the github/gluecron regexes below: those
  // only capture two path segments (owner/repo) and would silently
  // truncate a subgroup path like group/subgroup/project down to
  // group/subgroup, fetching the wrong (or a nonexistent) project.
  const gitlabMatch = repoUrl.match(GITLAB_URL_RE);
  if (gitlabMatch) {
    const projectPath = gitlabMatch[1].replace(/\/+$/, "").replace(/\.git$/i, "");
    if (!projectPath || !projectPath.includes("/")) {
      return emptyResult(startTime, "Invalid gitlab.com repository URL (expected gitlab.com/<group>[/<subgroup>...]/<project>)");
    }
    return runGitlabScan(projectPath, ref, tier, startTime, opts.modules, opts.trust);
  }

  // The URL's PARSED host decides the platform (repo-url.js); anything unrecognised is invalid, never a guess.
  const parsedRepo = parseHostedRepoUrl(repoUrl);
  if (!parsedRepo) {
    return emptyResult(startTime, "Invalid repository URL (expected merjax.com/<owner>/<repo> or github.com/<owner>/<repo>)");
  }
  const { owner, repo, host } = parsedRepo;
  if (opts.gatePublicMerjax === true && host === "gluecron") {  // retired-ok: compatibility identifier
    const gate = await doorGate().gateDoorMerjax(owner, repo);
    if ("refusal" in gate) return { ...emptyResult(startTime, gate.refusal.error), ...gate.refusal };
    [ref, opts] = [gate.ref, { ...opts, publicMerjax: true }];
  }

  // The host is a fact of the job (the URL carries it): a Merjax-hosted job never touches GitHub and the reverse.
  // A caller that supplies a credential (or runs inside withoutServerCredential) never reaches the server's own token.
  const auth = opts.credential ?? await resolveRepoAuth(owner, repo, { host });
  if (!opts.credential && host === "gluecron" && !auth.token) {
    const refused = emptyResult(startTime, `Cannot access repository ${owner}/${repo}: ${auth.error || "Merjax could not be read"}`, auth.source);
    // Our own token refused: typed like the tree read's server_credential_rejected, so it retries (never terminal by its text).
    if ("serverCredentialRejected" in auth && auth.serverCredentialRejected) refused.notCheckedReason = "git-host:server_credential_rejected";
    return refused;
  }
  // A missing token is not fatal for a PUBLIC repo (loadRepoFiles reads the anonymous archive); private repos fail below.
  const token = auth.token || "";
  const normalisedTier = resolveExecutorTier(tier);
  const engineTier = CLI_ENGINE_TIERS.has(normalisedTier);
  // The archive and workspace load has its own allowance; the engine budget starts when the engine starts (hosted-budget.js).
  const loadDeadlineMs = startTime + HOSTED_LOAD_ALLOWANCE_MS;

  // A head that merges the target branch into the PR branch is compared against the side merged IN,
  // not the branch's previous tip (diff-scope.js baseForMergeHead). Narrowing must be PROVEN: the base
  // must be the push's previous tip (baseSource), the head must have exactly the two parents, and the
  // merged-in parent must be on the default branch (tip or ancestor). Anything unknown keeps the base.
  const origBaseRef = baseRef;
  let parentsUnknown = false;
  const ds = opts.diffScope;
  const rb = opts.rebase;
  if (baseRef && /^[0-9a-f]{40}$/i.test(ref) && ds?.eligible === true && rb?.baseSource === BASE_SOURCES.PUSH_BEFORE && engineTier && !opts.modules && !opts.credential) {
    const read = await fetchCommitParents(owner, repo, ref, token, host);
    if (!("parents" in read)) parentsUnknown = true;
    else {
      const other = mergedInParent({ base: baseRef, baseSource: rb.baseSource, parents: read.parents });
      const target = rb.defaultBranch;
      const proof = other && target ? await fetchCommitOnBranch(owner, repo, other, target, token, host) : null;
      baseRef = baseForMergeHead({ base: baseRef, baseSource: rb.baseSource, parents: read.parents, otherParentOnTarget: proof !== null && "onTarget" in proof && proof.onTarget === true }).base;
    }
  }
  const prResolved = await resolveHostedPrCompare({ owner, repo, ref, baseRef, origBaseRef, baseSource: rb?.baseSource, defaultBranch: rb?.defaultBranch, token, host, credential: opts.credential, eligible: ds?.eligible === true && engineTier && !opts.modules, client: { gluecronApi, withoutServerCredential, fetchCommitOnBranch, readCappedText, RESPONSE_TOO_LARGE } }); // retired-ok: compatibility identifier
  baseRef = prResolved.baseRef;
  let prScopeMeta = prResolved.prScopeMeta;

  // Whole repo in one archive read (credentialed → anonymous → per-blob API); no 50-file sample (a 2,000-file Full scan saw 2.5%).
  let loaded;
  try {
    const load = () => loadRepoFiles(owner, repo, ref, token, {
      maxFiles: engineTier ? (baseRef ? WIDE_MAX_FILES : ENGINE_MAX_FILES) : QUICK_MAX_FILES,
      ...(opts.freeSuite ? freeSuiteReadOptions() : {}),
      prioritize: prioritizeManifest,
      deadlineMs: loadDeadlineMs,
      host,
      branchRef: opts.branchRef,
      // The free scan has just proved this Merjax repository public (gatePublicMerjaxRepo): read its archive with no credential.
      ...(opts.publicMerjax === true && host === "gluecron" ? { anonymousPublic: true } : {}),  // retired-ok: compatibility identifier
      withDigests: engineTier && !!baseRef,
    });
    // A caller that supplied a credential (even the anonymous one) reads with NO server credential,
    // on any rung (gluecron-client.ts withoutServerCredential).
    loaded = await (opts.credential ? withoutServerCredential(host, token, load) : load());
  } catch (err) {
    // A host read that failed keeps its real reason (AUDIT-4): the repository was
    // NOT checked: not a finding about it and not a clean result. Credential and
    // host faults are not retried as "notChecked" (the worker retries 5xx and
    // timeouts itself), so only the ones that cannot fix themselves carry the flag.
    if (isGitHostReadError(err)) {
      const result = emptyResult(startTime, `Cannot access repository ${owner}/${repo}: ${err.message} (not checked: no findings were produced about this repository)`, auth.source);
      if (!err.retryable) {
        result.notChecked = true;
        result.notCheckedReason = `git-host:${err.kind}`;
      }
      return result;
    }
    // A missing repository reads "not found", never a credential problem (GT-F.67).
    if (isRepoNotFound(err)) {
      return emptyResult(startTime, `Cannot access repository ${owner}/${repo}: ${err.message}`, auth.source);
    }
    return emptyResult(
      startTime,
      `Cannot access repository ${owner}/${repo} (${err instanceof Error ? err.message : "tree read failed"})${auth.error ? ` — ${auth.error}` : ""}`,
      auth.source
    );
  }
  const { paths: files } = loaded;
  let fileContents = loaded.fileContents;
  if (files.length === 0) {
    return emptyResult(
      startTime,
      `Cannot access repository ${owner}/${repo} — empty tree returned`,
      auth.source
    );
  }
  if (loaded.warning) {
    console.warn(`[scan-executor] ${owner}/${repo}: ${loaded.warning}`);
  }

  // Line-level attribution (changed-lines.js): when a base commit is known, diff its tree against head so
  // `inDiff` marks inserted/modified lines and `inChangedFile` marks touched files (strict/admin mode enforces
  // on `inDiff`; with no base the whole repo is enforced). Base load is skipped if head lost files or deadline passed.
  let changedFiles: Map<string, ReturnType<typeof changedLines>> | null = null;
  let changedAllRead: boolean | null = null;
  let changedUnread: { count: number | null; paths: string[]; byReason?: Record<string, number> } | undefined;
  // Read oversize changed files whose base version could not be read: judged as wholly changed (said in the report).
  let baseUnread: { count: number; paths: string[] } | undefined;
  let deletedFiles: string[] = [];
  // The base load is a refinement: skipped when the head load already lost
  // files to the host (the host is struggling) or the deadline has passed, so
  // a hanging host cannot cost the head load AND a second one (a double run
  // past the stuck-row threshold).
  const headUnread = loaded.readCoverage ? loaded.readCoverage.unread : 0;
  const headCount = fileContents.length;
  const headEndMissing = Boolean((loaded as { endMissing?: boolean }).endMissing);
  const headTreeIncomplete = Boolean(headEndMissing || loaded.truncatedBy === "host-tree");
  const headCutAtWideCap = loaded.truncated === true;
  let baseEndMissing = false;
  if (baseRef && engineTier && headUnread === 0 && Date.now() < loadDeadlineMs) {
    try {
      const loadBase = () => loadRepoFiles(owner, repo, baseRef, token, {
        maxFiles: WIDE_MAX_FILES,
        prioritize: prioritizeManifest,
        deadlineMs: loadDeadlineMs,
        host,
        withDigests: true,
      });
      // The base commit is read under the same rule as the head: a caller-supplied
      // credential means NO server credential on any rung.
      let baseLoaded: Awaited<ReturnType<typeof loadRepoFiles>> | null = await (opts.credential ? withoutServerCredential(host, token, loadBase) : loadBase());
      baseEndMissing = Boolean((baseLoaded as { endMissing?: boolean }).endMissing);
      // A base tree that could not be read in full would make every unread file
      // look "new in this change"; unattributed is the honest answer.
      if (baseLoaded.readCoverage && baseLoaded.readCoverage.unread > 0) {
        throw new Error(`${baseLoaded.readCoverage.unread} base files could not be read from the git host`);
      }
      // The changed set. With a digest of every text file on both sides (the archive reads), a path is
      // changed when its digests differ or it is new, up to the archive reader's caps: a file beyond the wide
      // read is compared by digest and its text is fetched only when it changed. Without them (the per-file
      // fallback) the sets can only be compared where both sides were read, and the answer is partial.
      const headD = loaded.digests, baseD = baseLoaded.digests;
      const byDigest = !!(headD && baseD && loaded.digestsComplete && baseLoaded.digestsComplete && loaded.contentOf && baseLoaded.contentOf);
      let headContentOf = loaded.contentOf, baseContentOf = baseLoaded.contentOf;
      // The archive reader's retention budget (file count, retained bytes) can drop the text of a file whose
      // digest it still holds. A changed path with no text on a side is fetched by a targeted re-read of
      // just those paths, so a large repository's late-sorting changed file is read, not "not read".
      if (byDigest && headD && baseD && headContentOf && baseContentOf && Date.now() < loadDeadlineMs) {
        const want = missingChangedText(headD, baseD, headContentOf, baseContentOf, fileContents, ENGINE_MAX_FILES);
        if (want.head.size > 0 || want.base.size > 0) {
          const reread = async (r: string, paths: ReadonlySet<string>) => {
            if (paths.size === 0) return new Map<string, string>();
            const run = () => loadRepoFiles(owner, repo, r, token, { maxFiles: paths.size, deadlineMs: loadDeadlineMs, host, branchRef: opts.branchRef, onlyPaths: paths, withDigests: true });
            const got = await (opts.credential ? withoutServerCredential(host, token, run) : run());
            const text = new Map(got.fileContents.map((f) => [f.path, f.content] as [string, string]));
            if (got.dispose) got.dispose(); // the few re-read files are in hand: the on-disk copy is not needed
            return text;
          };
          try {
            const [h, b] = await Promise.all([reread(ref, want.head), reread(baseRef, want.base)]);
            const hc = headContentOf, bc = baseContentOf;
            headContentOf = (p: string) => hc(p) ?? h.get(p);
            baseContentOf = (p: string) => bc(p) ?? b.get(p);
          } catch (err) { // error-ok — a failed re-read leaves those paths unread, which is reported, never a pass
            console.warn(`[scan-executor] ${owner}/${repo}: changed-file re-read failed:`, err instanceof Error ? err.message : String(err));
          }
        }
      }
      const baseByPath = new Map<string, string>();
      const sameAsHead = new Set<string>();
      let readable = fileContents;
      // Changed paths no scan can read: a path on both sides with a digest on only one (it became, or
      // stopped being, binary or over the per-file byte cap). Counted as changed and unread, never as read.
      const unreadableChanged: string[] = [];
      const unreadReason = new Map<string, string>(); // path -> why it stayed unread (oversize-read.js reasons)
      const baseUnreadPaths: string[] = [];
      const oversizeCandidates: Array<{ path: string; headSize: number; baseSize?: number }> = [];
      if (byDigest && headD && baseD && headContentOf && baseContentOf) {
        const have = new Set(fileContents.map((f) => f.path));
        readable = [...fileContents];
        for (const [p, d] of headD) {
          if (baseD.get(p) === d) { sameAsHead.add(p); continue; }
          const before = baseContentOf(p);
          if (before !== undefined) baseByPath.set(p, before);
          if (have.has(p)) continue;
          const text = headContentOf(p);
          if (text !== undefined) readable.push({ path: p, content: text });
          else if (loaded.oversizeSizes && loaded.oversizeSizes.has(p)) oversizeCandidates.push({ path: p, headSize: loaded.oversizeSizes.get(p) as number, baseSize: baseLoaded?.oversizeSizes?.get(p) });
          else { unreadableChanged.push(p); unreadReason.set(p, "not-readable"); }
        }
        // Changed text files over the per-file limit are read one by one, bounded (oversize-read.js); what
        // is past a bound, or fails, stays changed and unread with its reason.
        if (oversizeCandidates.length > 0) {
          const baseHost = baseRef as string;
          const got = await readOversizeChanged(oversizeCandidates, async (p, side) => {
            if (Date.now() >= loadDeadlineMs) return { state: "unreadable", content: "" };
            return readBlob(owner, repo, p, side === "head" ? ref : baseHost, token, { host, maxBytes: OVERSIZE_READ_MAX_RESPONSE_BYTES });
          });
          for (const [p, v] of got.read) {
            readable.push({ path: p, content: v.content });
            if (v.baseContent !== undefined) baseByPath.set(p, v.baseContent);
          }
          for (const [p, why] of got.unread) { unreadableChanged.push(p); unreadReason.set(p, why); }
          // A read file whose base could not be read is judged as wholly changed: said in the report.
          for (const p of got.baseUnread.keys()) if (got.read.has(p)) baseUnreadPaths.push(p);
          // Read now, so no longer "never read": the report must not count them as unread.
          if (loaded.unreadFiles) loaded.unreadFiles.oversize = Math.max(0, loaded.unreadFiles.oversize - got.read.size);
        }
        const headListed = new Set(files);
        for (const p of baseD.keys()) if (!headD.has(p) && headListed.has(p)) unreadableChanged.push(p);
        // The head snapshot is not needed past this point; drop its accessors so the engine run does not
        // keep the whole archive alive (the base one goes with baseLoaded below).
        loaded.contentOf = undefined;
        loaded.digests = undefined;
      } else {
        // Compared one file at a time: a file's text may live on disk (snapshot-spool.js), so no map of every head text.
        const headByPath = new Map(fileContents.map((f) => [f.path, f]));
        for (const f of baseLoaded.fileContents) {
          const text = f.content;
          if (headByPath.get(f.path)?.content === text) sameAsHead.add(f.path);
          else baseByPath.set(f.path, text);
        }
      }
      const headPaths = new Set(files);
      deletedFiles = baseLoaded.paths.filter((p: string) => !headPaths.has(p));
      // A path new at the head may be a git rename (-M50%) of one the change removed: its old lines are the
      // rename source's, not new in this change (changed-lines.js `renameSources`, the one definition).
      const newPaths = readable.filter((f) => !baseByPath.has(f.path) && !sameAsHead.has(f.path));
      if (newPaths.length > 0 && deletedFiles.length > 0) {
        const removedTexts: Array<{ path: string; content: string }> = [];
        const bl = baseLoaded;
        const baseText = byDigest && baseContentOf ? baseContentOf : (p: string) => bl.fileContents.find((f) => f.path === p)?.content;
        for (const p of deletedFiles) { const t = baseText(p); if (typeof t === "string") removedTexts.push({ path: p, content: t }); }
        for (const [p, t] of renameSources(newPaths, removedTexts)) baseByPath.set(p, t);
      }
      // Every base text that matters is in `baseByPath` now; the base snapshot's on-disk copy goes with it.
      if (baseLoaded.dispose) baseLoaded.dispose();
      baseLoaded = null;
      let changedAll = new Map<string, ReturnType<typeof changedLines>>();
      for (const f of readable) {
        if (!sameAsHead.has(f.path)) changedAll.set(f.path, changedLines(baseByPath.get(f.path), f.content));
      }
      const prApplied = applyHostedPrCompare({ prCompare: prResolved.prCompare, changedAll, readable, headTreePaths: files, deletedFiles, unreadableChanged, unreadWhy: loaded.unreadWhy, headTreeIncomplete, headSha: ref, baseSha: baseRef });
      if (prApplied.prScopeMeta) prScopeMeta = prApplied.prScopeMeta;
      changedAll = prApplied.changedAll;
      deletedFiles = prApplied.deletedFiles;
      // The cap is applied now: manifests, then the changed paths, then the rest.
      const capped = capChangedFirst(readable, new Set(changedAll.keys()), ENGINE_MAX_FILES);
      fileContents = capped.kept;
      changedFiles = new Map();
      for (const f of fileContents) {
        const c = changedAll.get(f.path);
        if (c !== undefined) changedFiles.set(f.path, c);
      }
      // Three answers: false (a changed path did not fit or was unreadable), null (head cut at wide cap with
      // no digests or compare list), true (complete changed set via digests, compare API, or uncapped trees).
      const setComplete = byDigest || (!headCutAtWideCap && !headEndMissing && !baseEndMissing);
      const changedSetComplete = setComplete || (prApplied.prScopeApplied && !headTreeIncomplete);
      if (baseUnreadPaths.length > 0) baseUnread = { count: baseUnreadPaths.length, paths: [...baseUnreadPaths].sort().slice(0, 20) };
      const unreadCount = capped.changedBeyondCap + unreadableChanged.length;
      if (unreadCount > 0) changedAllRead = false;
      else changedAllRead = changedSetComplete ? true : null;
      changedUnread = changedAllRead === false
        ? { count: changedSetComplete ? unreadCount : null, paths: [...unreadableChanged, ...capped.unreadPaths].slice(0, 20), byReason: unreadByReason(unreadableChanged, unreadReason, capped.unreadPaths) }
        : undefined;
      // The repository was capped whenever more files were read than the cap, changed ones or not.
      if (unreadableChanged.length > 0 && capped.changedBeyondCap === 0) {
        loaded.warning = `${unreadableChanged.length} changed file(s) became or stopped being binary or larger than the per-file read limit — not checked for this change.`;
      } else if (capped.changedBeyondCap > 0) {
        loaded.truncated = true;
        loaded.warning = `${unreadCount} changed file(s) were not read (${capped.changedBeyondCap} beyond the ${ENGINE_MAX_FILES}-file scan cap) — not checked for this change.`;
      } else if (byDigest && (headCount > ENGINE_MAX_FILES || loaded.truncated)) {
        loaded.truncated = true;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { changedReadClauseFor } = require("./gate-verdict") as { changedReadClauseFor: (u: unknown) => string };
        const among = changedReadClauseFor(loaded.unreadFiles).replace(/^including /, "with ");
        loaded.warning = `Repository has more text files than the ${ENGINE_MAX_FILES}-file scan cap — analysed ${ENGINE_MAX_FILES}, ${among} among them (binary files and files over the per-file read limit are never read); findings in the remainder are not reported.`;
      } else if (headCount > ENGINE_MAX_FILES) {
        loaded.truncated = true;
        loaded.warning = loaded.warning || `Repository has more text files than the ${ENGINE_MAX_FILES}-file scan cap — analysed the first ${ENGINE_MAX_FILES}, with the files this change touched among them; findings in the remainder are not reported.`;
      }
    } catch (err) { // error-ok — attribution is a refinement; a base read failure must not fail the scan
      console.warn(`[scan-executor] ${owner}/${repo}: base ${baseRef.slice(0, 7)} unreadable, findings not attributed:`, err instanceof Error ? err.message : String(err));
      changedFiles = null;
      changedAllRead = null;
      changedUnread = undefined;
    }
  }
  if (engineTier && fileContents.length > ENGINE_MAX_FILES) {
    // No base (or no usable one): the loader's own order, cut at the cap, as before the wide read.
    fileContents = fileContents.slice(0, ENGINE_MAX_FILES);
    loaded.truncated = true;
    loaded.warning = loaded.warning || `Repository has more text files than the ${ENGINE_MAX_FILES}-file scan cap — analysed the first ${ENGINE_MAX_FILES}; findings in the remainder are not reported.`;
  }
  // A capped tree whose digests could not answer: the host's own path list for the change can. Every listed path
  // that is in the head tree must have been read; one that was not is named and the plan falls back (never narrowed).
  if (engineTier && changedAllRead === null && !headEndMissing && changedFiles && Array.isArray(opts.changedPaths) && opts.changedPaths.length > 0) {
    const hostSet = changedSetFromHostList(opts.changedPaths, files, fileContents.map((f) => f.path));
    if (hostSet.unread.length > 0) {
      changedAllRead = false;
      changedUnread = { count: hostSet.unread.length, paths: hostSet.unread.slice(0, 20), byReason: { "file-cap": hostSet.unread.length } };
    } else {
      changedAllRead = true;
      const text = new Map(fileContents.map((f) => [f.path, f] as const));
      for (const p of hostSet.read) if (!changedFiles.has(p)) changedFiles.set(p, changedLines(undefined, (text.get(p) as { content: string }).content));
      for (const p of hostSet.deleted) if (!deletedFiles.includes(p)) deletedFiles.push(p);
    }
  }
  const attribute = (f: RankedFinding) => {
    if (!changedFiles) return f;
    const lines = f.file ? changedFiles.get(f.file) : undefined;
    const inChangedFile = lines !== undefined;
    return { ...f, inChangedFile, inDiff: inChangedFile && lineInChange(lines, f.line) };
  };

  // ADR-020: a free pull-request scan checks the change (its changed files and their one-hop
  // neighbours) in the engine's diff mode; every other scan is a full scan. The plan names its
  // fallback, and the result carries the reason, so a full scan is never silently a narrowed one.
  const diffPlan = planDiffScope({
    eligible: opts.diffScope?.eligible === true && !opts.modules && normalisedTier === "deterministic",
    base: baseRef,
    changed: changedFiles ? [...changedFiles.keys()] : null,
    deleted: deletedFiles,
    filesInRepo: files.length,
    truncated: loaded.truncated === true || headUnread > 0,
    parentsUnknown,
    // A capped tree is diff-scoped only when the changed set is exact and every changed file was read.
    changedSetComplete: headUnread === 0 && changedAllRead === true,
  });
  // The engine's budget starts now, not at the scan's start: the load above had its own allowance.
  const budgetPlan = hostedEngineBudget({ startTime, now: Date.now(), engineBudgetMs: getHostedScanBudgetMs(normalisedTier), loadAllowanceMs: HOSTED_LOAD_ALLOWANCE_MS });
  const bytesAnalysed = bytesOf(fileContents); // before the engine: runEngineForTier disposes the spool
  const { modules, totalIssues, engineUsed, findings, findingSummary, rootCause, engineMeta } = await runEngineForTier({
    tier: normalisedTier,
    owner,
    repo,
    files,
    fileContents,
    token,
    deadlineMs: budgetPlan.engineDeadlineMs,
    coverage: { truncated: loaded.truncated, unreadWhy: loaded.unreadWhy },
    trust: opts.trust,
    ...(opts.licensedModules ? { licensedModules: opts.licensedModules } : {}),
    ...(opts.packEntitlements ? { packEntitlements: opts.packEntitlements } : {}),
    ...(opts.modules ? { modules: opts.modules } : {}),
    ...(diffPlan.scope === "diff" ? { diffScope: { base: diffPlan.base, changed: diffPlan.changed, ...(diffPlan.oversized ? { oversized: true } : {}), ...(diffPlan.deleted ? { deleted: diffPlan.deleted } : {}), ...(diffPlan.deletedNotLookedFor ? { deletedNotLookedFor: diffPlan.deletedNotLookedFor } : {}), ...(diffPlan.treeCapped ? { treeCapped: true, filesInTree: files.length } : {}) } } : {}),
  });
  // An eligible row that ran in full says why, on the result (engineMeta is absent only on the in-memory fallback).
  if (opts.diffScope?.eligible === true && diffPlan.scope === "full" && engineMeta) engineMeta.diffScopeFallback = diffPlan.reason;
  // What the next diagnosis needs without a database read: the plan, the load time, the engine's budget, each module's time.
  if (engineMeta) {
    engineMeta.loadMs = budgetPlan.loadMs;
    engineMeta.engineBudgetMs = budgetPlan.engineBudgetMs;
    engineMeta.moduleDurationsMs = Object.fromEntries(modules.map((m) => [m.name, m.duration]));
    if (opts.diffScope?.eligible === true) {
      engineMeta.diffScopePlan = diffPlan.scope === "diff"
        ? { scope: "diff", changed: diffPlan.changed.length, ...(diffPlan.treeCapped ? { treeCapped: true } : {}), ...(diffPlan.oversized ? { oversized: true } : {}) }
        : { scope: "full", reason: diffPlan.reason };
      if (prScopeMeta) engineMeta.prDiffScope = prScopeMeta;
    }
  }
  // Which rule decided the row was eligible (pull-request, the real default branch, or the name list).
  if (opts.diffScope?.eligible === true && opts.diffScope.decidedBy && engineMeta) engineMeta.diffScopeDecidedBy = opts.diffScope.decidedBy;
  const engineStopped = engineNotCheckedResult(startTime, engineMeta, auth.source);
  if (engineStopped) return engineStopped;
  const scopedFailure = scopedEngineFailure(opts.modules, engineMeta);
  if (scopedFailure) return { ...emptyResult(startTime, scopedFailure, auth.source), engineMeta };
  if (engineTier && engineUsed !== "cli") {
    console.warn(`[scan-executor] ${owner}/${repo} (${normalisedTier}): CLI engine unavailable — served in-memory ${modules.length}-module fallback`);
  }

  const workspaceTruncated = Boolean(engineMeta && (engineMeta as { workspaceTruncated?: boolean }).workspaceTruncated === true);
  const workspaceDropped = Array.isArray((engineMeta as { droppedPaths?: unknown } | undefined)?.droppedPaths)
    ? ((engineMeta as { droppedPaths: string[] }).droppedPaths)
    : [];
  const workspaceDroppedCount = Number((engineMeta as { droppedByCap?: unknown } | undefined)?.droppedByCap) || workspaceDropped.length;
  if (workspaceTruncated && changedFiles && changedFiles.size > 0) {
    const droppedChanged = workspaceDropped.filter((p) => changedFiles!.has(p));
    if (droppedChanged.length > 0 || workspaceDroppedCount > workspaceDropped.length) {
      changedAllRead = false;
      const existingPaths = changedUnread && Array.isArray(changedUnread.paths) ? changedUnread.paths : [];
      const mergedPaths = [...new Set([...existingPaths, ...droppedChanged])].slice(0, 20);
      const prevCount = changedUnread && typeof changedUnread.count === "number" ? changedUnread.count : 0;
      const prevReasons = (changedUnread && changedUnread.byReason) ? { ...changedUnread.byReason } : {};
      prevReasons["workspace-cap"] = (prevReasons["workspace-cap"] ?? 0) + (droppedChanged.length || workspaceDroppedCount);
      changedUnread = { count: prevCount + (droppedChanged.length || workspaceDroppedCount), paths: mergedPaths, byReason: prevReasons };
    }
  }
  const filesAnalysedCount = workspaceTruncated && typeof (engineMeta as { filesWritten?: unknown } | undefined)?.filesWritten === "number"
    ? (engineMeta as { filesWritten: number }).filesWritten
    : fileContents.length;

  return {
    status: "complete",
    modules,
    totalModules: modules.length,
    completedModules: completedModulesOf({ modules }, modules.length),
    totalIssues,
    totalFixed: 0,
    duration: Date.now() - startTime,
    authSource: auth.source,
    filesAnalysed: filesAnalysedCount,
    bytesAnalysed,
    filesInRepo: files.length,
    // A result the child had to trim to the server's cap says so here (engineMeta.resultTruncated), never silently.
    ...coverageFieldsOf(loaded, { workspaceTruncated, workspaceDroppedCount, resultTruncated: engineMeta?.resultTruncated,
      filesAnalysed: filesAnalysedCount, filesInRepo: files.length, cap: engineTier ? ENGINE_MAX_FILES : QUICK_MAX_FILES }),
    readCoverage: loaded.readCoverage && loaded.readCoverage.unread > 0 ? loaded.readCoverage : null,
    unreadFiles: loaded.unreadFiles && loaded.unreadFiles.binary + loaded.unreadFiles.oversize + loaded.unreadFiles.unspecified > 0 ? loaded.unreadFiles : null,
    engine: engineUsed,
    findings: findings ? findings.map(attribute) : findings,
    findingSummary,
    rootCause: rootCause ?? null,
    engineMeta,
    changedFiles: changedFiles ? changedFiles.size : null,
    changedAllRead,
    ...(changedUnread ? { changedUnread } : {}),
    ...(baseUnread ? { baseUnread } : {}),
    // A pull-request scan on an engine tier whose changed set is unknown AND whose head read was incomplete
    // (cut at a cap, or files the host would not give) cannot say the change was judged (KI 182). A fully
    // read head with no usable base is enforced whole-repo, so every file was judged: not this.
    ...(engineTier && opts.diffScope?.decidedBy === "pull-request" && changedAllRead === null && (loaded.truncated === true || headUnread > 0) ? { changedSetUnknown: true } : {}),
    baseRef,
  };
}

/**
 * Run a PAID scan job (the Stripe webhook's) and update Stripe, idempotently. The
 * idempotency decision is "has THIS checkout session's scan already been claimed"
 * (paid_session_claims), not "is the payment succeeded": under charge-upfront the
 * payment is always succeeded by the time the webhook arrives, so the old check
 * skipped every webhook-started scan. A retry of the webhook, or the buyer's browser
 * reaching /api/scan/run first, loses the claim and starts nothing; a failed run
 * releases the claim so a retry can run.
 */
export async function runScanJob(params: {
  jobId: string;
  sessionId: string;
  paymentIntentId: string;
  repoUrl: string;
  tier: string;
  scanId?: string;
  customerEmail?: string;
  tierPriceUsd?: number;
  /** What Stripe's session says (payment_status === "paid"). Required: no caller may assume it. */
  paid: boolean;
}): Promise<{ skipped: boolean; reason?: string; result?: ScanResult }> {
  const { jobId, sessionId, paymentIntentId, repoUrl, tier, scanId, customerEmail, tierPriceUsd, paid } = params;

  if (!STRIPE_SECRET_KEY) {
    return { skipped: true, reason: "stripe_not_configured" };
  }

  const decision = decidePaidSession({ capability: "scan", session: { paid: paid === true, tier, repoUrl }, target: { repoUrl } });
  if (!decision.ok) return { skipped: true, reason: `not_entitled:${decision.reason}` };
  let claimed: { state: string; reason?: string };
  try {
    claimed = await paidClaims.claim(getDb(), { sessionId, kind: "scan", targetKey: decision.targetKey, tier });
  } catch { // error-ok: no database is "not checked", which authorises nothing
    claimed = { state: "not_checked", reason: "claim store unreadable" };
  }
  if (claimed.state !== "won") {
    return { skipped: true, reason: `${claimed.state === "refused" ? "already_claimed" : "claim_not_checked"}:${claimed.reason ?? ""}` };
  }
  const evidenceScanId = scanId || sessionId || jobId;
  const emitEvidence = async (fn: "recordScanStarted" | "recordScanOutcome", o: Record<string, unknown>) => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      await (require("./scan-evidence-hooks") as Record<string, (s: unknown, a: Record<string, unknown>) => Promise<unknown>>)[fn]({ getDb }, o);
    } catch (evErr) { // error-ok — evidence logging must never abort a scan or claim settlement
      console.warn("[GateTest] evidence write failed:", evErr instanceof Error ? evErr.message : String(evErr));
    }
  };
  await emitEvidence("recordScanStarted", { scanId: evidenceScanId, tier, target: repoUrl, email: customerEmail });

  // Stamp the job id (support / dispute defence); the claim above is the lock.
  try {
    await stripeApi(
      "POST",
      `/v1/payment_intents/${paymentIntentId}`,
      new URLSearchParams({
        "metadata[scan_job_id]": jobId,
        "metadata[scan_status]": "running",
      }).toString()
    );
  } catch (err) { // error-ok — job-stamp failure is not fatal; scan still runs
    console.error("[GateTest] Failed to stamp job id:", err);
  }

  let result: ScanResult;
  try {
    // No customer is proven on this path (the buyer only NAMED the repository at checkout, and a
    // checkout e-mail is not a verified identity), so it reads ANONYMOUSLY, always: never the App
    // installation (that would read a private repository for whoever named it, and say whether
    // the App is installed there) and never the server token.
    result = await runScan(repoUrl, tier, { credential: { token: "", source: "anonymous" }, trust: "untrusted" });
  } catch (err) {
    // The raw text goes to the log; the result carries the authored sentence (and is stored as such).
    result = {
      status: "failed", modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 0,
      error: loggedFailure("scan-executor", err, "The scan crashed before it could finish."),
    };
  }

  // A repository that cannot be read anonymously is NOT CHECKED here, not failed: the buyer has to
  // prove ownership (sign in as the owner) and start the scan from the result page, which takes
  // this same claim. It frees the claim without counting an attempt.
  // Only the not-found / no-access kinds say "not public"; a host outage keeps its own typed reason
  // (and counts as the failure it is).
  const notReadable = Boolean(result.error) && (
    result.notCheckedReason === "git-host:credential_rejected" || result.notCheckedReason === "git-host:no_credential"
    || /^Cannot access repository [^:]+: repository (or ref )?not found/.test(result.error as string)
  );
  if (notReadable) {
    result = { ...result, error: "Not checked: this repository is not public. Sign in as the repository's owner, or install the App and sign in, then start the scan from the result page." };
  }

  // Write results to Stripe metadata.
  try {
    const modulesSummary = result.modules
      .map((m) => `${m.name}:${m.status}:${m.checks}:${m.issues}:${m.duration}`)
      .join("|");

    const updateParams = new URLSearchParams({
      "metadata[scan_job_id]": jobId,
      "metadata[scan_status]": result.status,
      "metadata[total_issues]": String(result.totalIssues),
      "metadata[total_modules]": String(result.totalModules),
      "metadata[total_fixed]": String(result.totalFixed),
      "metadata[scan_duration]": String(result.duration),
      "metadata[scan_completed]": new Date().toISOString(),
      "metadata[modules_list]": result.modules.map((m) => m.name).join(","),
      // The engine's verdict and the budget cut, so /api/scan/status keeps
      // saying "partial" / "not checked" for this paid scan (GT-3.12).
      ...gateMetadataParams(result.engineMeta, result.modules),
    });

    const chunks: string[] = [];
    let current = "";
    for (const entry of modulesSummary.split("|")) {
      if ((current + "|" + entry).length > 490) {
        chunks.push(current);
        current = entry;
      } else {
        current = current ? current + "|" + entry : entry;
      }
    }
    if (current) chunks.push(current);
    chunks.forEach((chunk, i) => {
      updateParams.set(`metadata[modules_${i}]`, chunk);
    });

    if (result.error) {
      // Payment metadata is read back by /api/scan/status: only the authored sentence (customerFailure) is written, never raw text.
      updateParams.set("metadata[scan_error]", customerFailure(result.error).slice(0, 500));
    }

    await stripeApi(
      "POST",
      `/v1/payment_intents/${paymentIntentId}`,
      updateParams.toString()
    );
  } catch (err) { // error-ok — metadata update is best-effort; capture/cancel still proceeds
    console.error("[GateTest] Stripe metadata update failed:", err);
  }

  // Update the database with scan results
  if (scanId) {
    try {
      const sql = getDb();
      // A budget-cut, fallback or report-only scan stores NO score: both badge
      // routes read this column and would print a letter over a subset (GT-F.15).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { scoreForStorage, partialSentence, deferredModulesForStorage } = require("./gate-verdict") as {
        scoreForStorage: (r: unknown) => number | null;
        partialSentence: (r: unknown) => string | null;
        deferredModulesForStorage: (r: unknown) => ScanModuleResult[];
      };
      const score = scoreForStorage(result);
      const dbStatus = result.status === "complete" && !result.error ? "completed" : "failed";
      // A cut run stores the modules the budget never started beside the ones
      // that ran (skipped = BUDGET_SKIP_REASON), so this row says partial or
      // not checked on its own: /api/scan/status reads its verdict from here
      // (GT-3.12). `modules_run` below stays the ones that ran.
      const resultsJson = JSON.stringify([...result.modules, ...deferredModulesForStorage(result)]);
      const modulesRun = result.modules.map((m) => m.name);
      const cutSentence = partialSentence(result);
      // The customer-visible summary of a failed run is an authored sentence (dashboard and /api/scan/status print it);
      // the raw engine text goes to the server log. No new column: the sentence is stored in `summary`, as before.
      if (result.error) console.error("[scan-executor] scan failed:", result.error);
      const summaryText = result.error ? customerReason(result.error, undefined, "failed") : `${result.totalModules} modules, ${result.totalIssues} issues${cutSentence ? ` — ${cutSentence}` : ""}`;

      await sql`UPDATE scans SET
        status = ${dbStatus},
        results = ${resultsJson}::jsonb,
        score = ${score},
        duration_ms = ${result.duration},
        modules_run = ${modulesRun},
        completed_at = NOW(),
        started_at = COALESCE(started_at, created_at),
        summary = ${summaryText}
      WHERE id = ${scanId}`;

      // Update customer stats
      if (customerEmail && result.status === "complete" && !result.error) {
        const spent = tierPriceUsd || 0;
        await sql`UPDATE customers SET
          total_scans = total_scans + 1,
          total_spent_usd = total_spent_usd + ${spent}
        WHERE email = ${customerEmail}`;
      }
    } catch (dbErr) { // error-ok — DB update is best-effort; Stripe metadata is the source of truth
      console.error("[GateTest] DB update failed (scan-executor):", dbErr);
    }
  }

  // Settle the claim: a delivered scan spends the purchase, a recorded failure frees it for a retry.
  const delivered = result.status === "complete" && !result.error;
  await emitEvidence("recordScanOutcome", { scanId: evidenceScanId, tier, result, notReadable, target: repoUrl, email: customerEmail });
  try {
    const sql = getDb();
    if (delivered) await paidClaims.complete(sql, { sessionId, kind: "scan" });
    else await paidClaims.release(sql, { sessionId, kind: "scan", countAttempt: !notReadable });
  } catch (claimErr) { // error-ok — an unsettled claim lapses on its own; the result is already final
    console.error("[GateTest] paid scan claim settle failed:", claimErr instanceof Error ? claimErr.message : String(claimErr));
  }

  // No capture/cancel call: payment captures at checkout (Craig 2026-05-18); a failed scan is a
  // support touchpoint, not an automatic refund. The metadata update above records the outcome.

  // Usage ledger (surface 'web'): identity is the checkout e-mail, else the payment intent.
  // Best-effort: the helper never throws and a failure is one warning.
  if (result.status === "complete" && !result.error) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ledger = require("./usage-ledger") as {
        recordUsageIfConfigured: (event: Record<string, unknown>) => Promise<number | null>;
        resolveAccountKey: (ids: Record<string, unknown>) => string | null;
        aiTotalsFromModules: (modules: unknown) => { aiCalls: number; tokensIn: number; tokensOut: number; usd: number };
        countBlockingFindings: (scanResult: unknown) => number;
      };
      const ai = ledger.aiTotalsFromModules(result.modules);
      await ledger.recordUsageIfConfigured({
        accountKey: ledger.resolveAccountKey({ email: customerEmail, fallback: `payment:${paymentIntentId}` }),
        surface: "web", repo: repoUrl, suite: tier, tier, scanId: scanId || jobId,
        modulesRun: result.modules.length, findingsTotal: result.totalIssues,
        findingsBlocking: ledger.countBlockingFindings(result),
        aiCalls: ai.aiCalls, tokensIn: ai.tokensIn, tokensOut: ai.tokensOut,
        usdEstimated: ai.usd, keyOwner: "gatetest", ...meterFieldsOf(result),
      });
    } catch (ledgerErr) { // error-ok — the ledger is observability; the scan result above is already final
      console.warn("[GateTest] usage ledger write failed (scan-executor, continuing):", ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr));
    }
  }

  return { skipped: false, result };
}
