/**
 * Hosted PR Diff-Scope Host Adapter (GT-F.262 / KI 199).
 *
 * Bridges the pure three-dot PR diff-scope resolver (`src/core/pr-diff-scope.js`)
 * into `scan-executor.ts` via the git host's compare API (GitHub today, Merjax
 * once `/api/v2/repos/:owner/:repo/compare/:base...:head` is served).
 * Never throws; unavailable, truncated, or malformed compare data fails closed.
 */
import { gluecronApi, withoutServerCredential, fetchCommitOnBranch } from "./gluecron-client"; // retired-ok: compatibility module path
import type { changedLines } from "./changed-lines";
import * as hostCredential from "./host-credential";
import * as diffBase from "../../../src/core/diff-base";
import * as prDiffScopeRaw from "../../../src/core/pr-diff-scope";

const { githubAuthHeader } = hostCredential as { githubAuthHeader: (token: string) => Record<string, string> };
const { isSafeRevision } = diffBase as { isSafeRevision: (r: unknown) => boolean };
const prDiffScope = prDiffScopeRaw as unknown as {
  resolvePrDiffScope: (i: Record<string, unknown>) => Record<string, unknown>;
  parseCompareApiResponse: (raw: unknown) => { ok: true; compareApiFiles: Array<{ filename: string; patch?: string; addedLines?: number[] }>; deletedFiles: string[]; mergeBaseSha: string | null; status: string | null } | { ok: false; reason: string };
  selectCompareBase: (i: { baseRef: string | null; origBaseRef: string | null; baseSource?: string; defaultBranch?: string }) => string | null;
  applyComparePrDiffScope: (i: Record<string, unknown>) => { applied: boolean; prScope: Record<string, unknown>; changedAll?: Map<string, ReturnType<typeof changedLines>>; deletedFiles?: string[]; unreadableChanged?: string[] };
  summarizePrDiffScope: (s: Record<string, unknown>) => Record<string, unknown> | null;
};

export type CompareFilesResult = { files: Array<{ filename: string; patch?: string; addedLines?: number[] }>; deletedFiles: string[]; mergeBaseSha: string | null; status: string | null } | { reason: string };
export type PrCompareData = Extract<CompareFilesResult, { files: unknown }>;

export async function fetchCompareFiles(owner: string, repo: string, base: string, head: string, token: string, host: "github" | "gluecron"): Promise<CompareFilesResult> { // retired-ok: compatibility identifier
  if (!isSafeRevision(base) || !isSafeRevision(head)) return { reason: "invalid or unsafe git ref supplied for compare API" };
  const label = host === "github" ? "GitHub" : "Merjax";
  const pathSuffix = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  try {
    let raw: unknown;
    if (host === "github") {
      const res = await fetch(`https://api.github.com/repos/${pathSuffix}?per_page=1`, { headers: { "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json", ...githubAuthHeader(token) }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return { reason: `${label} HTTP ${res.status}` };
      raw = await res.json();
    } else {
      if (typeof gluecronApi !== "function") return { reason: "Merjax compare API client unavailable" }; // retired-ok: compatibility identifier
      const res = await gluecronApi("GET", `/api/v2/repos/${pathSuffix}`); // retired-ok: compatibility identifier
      if (res.status < 200 || res.status >= 300) return { reason: `${label} HTTP ${res.status}` };
      raw = res.data;
    }
    const parsed = prDiffScope.parseCompareApiResponse(raw);
    return parsed.ok ? { files: parsed.compareApiFiles, deletedFiles: parsed.deletedFiles, mergeBaseSha: parsed.mergeBaseSha, status: parsed.status } : { reason: `${label} ${parsed.reason}` };
  } catch (err) { // error-ok: compare read failures return a reason, never throw
    return { reason: `${label} compare failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function resolveHostedPrCompare(input: { owner: string; repo: string; ref: string; baseRef: string | null; origBaseRef: string | null; baseSource?: string; defaultBranch?: string; token: string; host: "github" | "gluecron"; credential?: unknown; eligible: boolean }): Promise<{ baseRef: string | null; prCompare: PrCompareData | null; prScopeMeta: Record<string, unknown> | null }> { // retired-ok: compatibility identifier
  const { owner, repo, ref, baseRef, origBaseRef, baseSource, defaultBranch, token, host, credential, eligible } = input;
  if (!eligible || !baseRef || !/^[0-9a-f]{40}$/i.test(ref) || typeof fetchCommitOnBranch !== "function") return { baseRef, prCompare: null, prScopeMeta: null };
  const compareBase = prDiffScope.selectCompareBase({ baseRef, origBaseRef, baseSource, defaultBranch });
  if (!compareBase) return { baseRef, prCompare: null, prScopeMeta: null };
  const run = () => fetchCompareFiles(owner, repo, compareBase, ref, token, host);
  const cmp = await (credential && typeof withoutServerCredential === "function" ? withoutServerCredential(host, token, run) : run());
  if (!("files" in cmp)) return { baseRef, prCompare: null, prScopeMeta: prDiffScope.summarizePrDiffScope(prDiffScope.resolvePrDiffScope({ reason: cmp.reason, headSha: ref, baseSha: baseRef })) };
  const nextBase = cmp.mergeBaseSha && /^[0-9a-f]{40}$/i.test(cmp.mergeBaseSha) && cmp.mergeBaseSha.toLowerCase() !== ref.toLowerCase() ? cmp.mergeBaseSha.toLowerCase() : baseRef;
  return { baseRef: nextBase, prCompare: cmp, prScopeMeta: null };
}

export function applyHostedPrCompare(input: { prCompare: PrCompareData | null; changedAll: Map<string, ReturnType<typeof changedLines>>; readable: Array<{ path: string; content: string }>; headTreePaths: string[]; deletedFiles: string[]; unreadableChanged: string[]; headSha: string; baseSha: string | null }): { changedAll: Map<string, ReturnType<typeof changedLines>>; deletedFiles: string[]; prScopeApplied: boolean; prScopeMeta: Record<string, unknown> | null } {
  if (!input.prCompare) return { changedAll: input.changedAll, deletedFiles: input.deletedFiles, prScopeApplied: false, prScopeMeta: null };
  const scoped = prDiffScope.applyComparePrDiffScope({ compareApiFiles: input.prCompare.files, compareDeletedFiles: input.prCompare.deletedFiles, twoDotChanged: input.changedAll, readable: input.readable, headTreePaths: input.headTreePaths, unreadableChanged: input.unreadableChanged, headSha: input.headSha, baseSha: input.baseSha, mergeBaseSha: input.prCompare.mergeBaseSha });
  const prScopeMeta = prDiffScope.summarizePrDiffScope(scoped.prScope);
  if (!scoped.applied || !scoped.changedAll) return { changedAll: input.changedAll, deletedFiles: input.deletedFiles, prScopeApplied: false, prScopeMeta };
  input.unreadableChanged.splice(0, input.unreadableChanged.length, ...(scoped.unreadableChanged ?? []));
  return { changedAll: scoped.changedAll, deletedFiles: scoped.deletedFiles ?? input.deletedFiles, prScopeApplied: true, prScopeMeta };
}
