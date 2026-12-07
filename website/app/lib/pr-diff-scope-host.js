"use strict";

/**
 * Hosted PR Diff-Scope Host Adapter (GT-F.262 / KI 199).
 * Bridges `src/core/pr-diff-scope.js` into `scan-executor.ts` via the git host compare API.
 * Never throws; unavailable, truncated, or malformed compare data fails closed.
 */
const { githubAuthHeader, withoutServerCredential: defaultWithoutServerCredential } = require("./host-credential");
const { isSafeRevision } = require("../../../src/core/diff-base");
const prDiffScope = require("../../../src/core/pr-diff-scope");

const COMPARE_MAX_BYTES = 4 * 1024 * 1024;
const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9._-]+$/;
/** @param {unknown} v @returns {v is string} */
const isSafeRepoSlug = (v) => typeof v === "string" && SAFE_REPO_SLUG_RE.test(v) && v !== "." && v !== "..";

/**
 * @typedef {{ filename: string, patch?: string, addedLines?: number[] }} CompareApiFile
 * @typedef {{ files: CompareApiFile[], deletedFiles: string[], mergeBaseSha: string | null, status: string | null }} PrCompareData
 * @typedef {PrCompareData | { reason: string }} CompareFilesResult
 * @typedef {{ gluecronApi?: (method: string, path: string, body?: Record<string, unknown>, limits?: { maxBytes?: number }) => Promise<{ status: number, data: unknown }>, withoutServerCredential?: <T>(host: "github" | "gluecron", supplied: string, fn: () => Promise<T>) => Promise<T>, fetchCommitOnBranch?: (owner: string, repo: string, sha: string, branch: string, token: string, host: "github" | "gluecron") => Promise<unknown>, readCappedText?: (res: Response, maxBytes: number) => Promise<string | null>, RESPONSE_TOO_LARGE?: number }} PrCompareHostClient retired-ok: compatibility identifier
 */

/** @param {string} owner @param {string} repo @param {string} base @param {string} head @param {string} token @param {"github" | "gluecron"} host @param {PrCompareHostClient} [client] @returns {Promise<CompareFilesResult>} retired-ok: compatibility identifier */
async function fetchCompareFiles(owner, repo, base, head, token, host, client = {}) { // retired-ok: compatibility identifier
  if (host !== "github" && host !== "gluecron") return { reason: "unsupported-host" }; // retired-ok: compatibility identifier
  if (!isSafeRepoSlug(owner) || !isSafeRepoSlug(repo)) return { reason: "invalid or unsafe repository owner/name supplied for compare API" };
  if (!isSafeRevision(base) || !isSafeRevision(head)) return { reason: "invalid or unsafe git ref supplied for compare API" };
  const label = host === "github" ? "GitHub" : "Merjax";
  const { gluecronApi, readCappedText, RESPONSE_TOO_LARGE } = client || {}; // retired-ok: compatibility identifier
  try {
    /** @type {unknown} */
    let raw;
    if (host === "github") {
      const res = await fetch(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`, { headers: { "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json", ...githubAuthHeader(token) }, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) {
        let cancelNote = "";
        if (res.body) {
          try { await res.body.cancel(); } catch { cancelNote = " (body cancel failed)"; } // error-ok: non-OK body cancel failure is surfaced via static reason note
        }
        return { reason: `${label} HTTP ${res.status}${cancelNote}` };
      }
      if (typeof readCappedText !== "function") return { reason: "compare response reader unavailable" };
      const text = await readCappedText(res, COMPARE_MAX_BYTES);
      if (text === null) return { reason: "compare-response-too-large" };
      raw = JSON.parse(text);
    } else {
      if (typeof gluecronApi !== "function") return { reason: "Merjax compare API client unavailable" }; // retired-ok: compatibility identifier
      const res = await gluecronApi("GET", `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`, undefined, { maxBytes: COMPARE_MAX_BYTES }); // retired-ok: compatibility identifier
      if (res.status === (RESPONSE_TOO_LARGE || 413)) return { reason: "compare-response-too-large" };
      if (res.status < 200 || res.status >= 300) return { reason: `${label} HTTP ${res.status}` };
      raw = res.data;
    }
    const parsed = prDiffScope.parseCompareApiResponse(raw);
    return parsed.ok ? { files: parsed.compareApiFiles, deletedFiles: parsed.deletedFiles, mergeBaseSha: parsed.mergeBaseSha, status: parsed.status } : { reason: `${label} ${parsed.reason}` };
  } catch { // error-ok: compare read failures return a safe static reason, never throw
    return { reason: `${label} compare request failed` };
  }
}

/** @param {{ owner: string, repo: string, ref: string, baseRef: string | null, origBaseRef: string | null, baseSource?: string, defaultBranch?: string, token: string, host: "github" | "gluecron", credential?: unknown, eligible: boolean, client?: PrCompareHostClient }} input @returns {Promise<{ baseRef: string | null, prCompare: PrCompareData | null, prScopeMeta: Record<string, unknown> | null }>} retired-ok: compatibility identifier */
async function resolveHostedPrCompare(input) { // retired-ok: compatibility identifier
  const { owner, repo, ref, baseRef, origBaseRef, baseSource, defaultBranch, token, host, credential, eligible, client } = input;
  const hostClient = client || {};
  if (!eligible || !baseRef || !/^[0-9a-f]{40}$/i.test(ref) || typeof hostClient.fetchCommitOnBranch !== "function") return { baseRef, prCompare: null, prScopeMeta: null };
  const compareBase = prDiffScope.selectCompareBase({ baseRef, origBaseRef, baseSource, defaultBranch });
  if (!compareBase) return { baseRef, prCompare: null, prScopeMeta: null };
  const run = () => fetchCompareFiles(owner, repo, compareBase, ref, token, host, hostClient);
  const runWithoutCred = typeof hostClient.withoutServerCredential === "function" ? hostClient.withoutServerCredential : defaultWithoutServerCredential;
  const cmp = await (credential && typeof runWithoutCred === "function" ? runWithoutCred(host, token, run) : run());
  if (!("files" in cmp)) return { baseRef, prCompare: null, prScopeMeta: prDiffScope.summarizePrDiffScope(prDiffScope.resolvePrDiffScope({ reason: cmp.reason, headSha: ref, baseSha: baseRef })) };
  const nextBase = cmp.mergeBaseSha && /^[0-9a-f]{40}$/i.test(cmp.mergeBaseSha) && cmp.mergeBaseSha.toLowerCase() !== ref.toLowerCase() ? cmp.mergeBaseSha.toLowerCase() : baseRef;
  return { baseRef: nextBase, prCompare: cmp, prScopeMeta: null };
}

/** @template T @param {{ prCompare: PrCompareData | null, changedAll: Map<string, T>, readable: Array<{ path: string, content: string }>, headTreePaths: string[], deletedFiles: string[], unreadableChanged: string[], unreadWhy?: unknown, headTreeIncomplete?: boolean, headSha: string, baseSha: string | null }} input @returns {{ changedAll: Map<string, T>, deletedFiles: string[], prScopeApplied: boolean, prScopeMeta: Record<string, unknown> | null }} */
function applyHostedPrCompare(input) {
  if (!input.prCompare) return { changedAll: input.changedAll, deletedFiles: input.deletedFiles, prScopeApplied: false, prScopeMeta: null };
  const scoped = prDiffScope.applyComparePrDiffScope({ compareApiFiles: input.prCompare.files, compareDeletedFiles: input.prCompare.deletedFiles, twoDotChanged: input.changedAll, readable: input.readable, headTreePaths: input.headTreePaths, unreadableChanged: input.unreadableChanged, unreadWhy: input.unreadWhy, headTreeIncomplete: Boolean(input.headTreeIncomplete), headSha: input.headSha, baseSha: input.baseSha, mergeBaseSha: input.prCompare.mergeBaseSha });
  const prScopeMeta = prDiffScope.summarizePrDiffScope(scoped.prScope);
  if (!scoped.applied || !scoped.changedAll) return { changedAll: input.changedAll, deletedFiles: input.deletedFiles, prScopeApplied: false, prScopeMeta };
  input.unreadableChanged.splice(0, input.unreadableChanged.length, ...(scoped.unreadableChanged ?? []));
  return { changedAll: scoped.changedAll, deletedFiles: scoped.deletedFiles ?? input.deletedFiles, prScopeApplied: true, prScopeMeta };
}

module.exports = { COMPARE_MAX_BYTES, fetchCompareFiles, resolveHostedPrCompare, applyHostedPrCompare };
