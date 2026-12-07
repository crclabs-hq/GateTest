// TODO(host-parity): GitHub reads are still untyped for a refused credential: a 401 is terminal only by the
// text rule (scan-queue-store.js TERMINAL_RE), a 403 retries generically, and no operator signal is raised.
// Give GitHub tree and archive reads the same refusedCredentialKind split (ours = getGithubToken() is retryable
// plus signalServerCredentialRejected; the customer's installation token is terminal): it touches
// website/app/lib/github-bridge.js and the GitHub rungs of loadRepoFiles in this file.
/**
 * Gluecron client — HTTP wrapper the website-side routes use to talk to
 * Gluecron (our own git host). This REPLACES the GitHub App integration
 * (`github-app.ts`) for every path that was previously minting GitHub
 * installation tokens — health check, scan/run, scan/fix, scan-executor.
 *
 * Public surface mirrors `github-app.ts` so callers swap with a minimal
 * diff (just change the import). That's deliberate: the point of the
 * HostBridge + gluecron-client split is that callers shouldn't have to
 * care which host they're talking to beyond the import line.
 *
 * Auth: a single PAT carried in the `MERJAX_API_TOKEN` env var (alias `GLUECRON_API_TOKEN`) (format:
 * `glc_<64hex>`, `repo` scope). No JWT, no installation tokens — Gluecron
 * is PAT-first by design.
 *
 * Base URL: `MERJAX_BASE_URL` / `GLUECRON_BASE_URL` (defaults to https://merjax.com).
 *
 * Wire contract endpoints used here:
 *   GET  /api/v2/repos/:owner/:repo            — metadata / access probe
 *   GET  /api/v2/repos/:owner/:repo/tree/:ref  — recursive tree
 *   GET  /api/v2/repos/:owner/:repo/contents/:path — base64 file contents
 *   POST /api/v2/repos/:owner/:repo/statuses/:sha  — commit status
 *   POST /api/v2/repos/:owner/:repo/pulls/:number/comments — PR comment
 *   GET  /api/v3/repos/:owner/:repo/issues/:number/comments — find GateTest's comment
 *   PATCH /api/v3/repos/:owner/:repo/issues/comments/:id — update it in place
 *        (not served by Gluecron as of 2026-10-15: lib/pr-comment.js then
 *        posts a fresh comment and reports the refusal)
 *   POST /api/v2/repos/:owner/:repo/git/refs   — create branch
 *   PUT  /api/v2/repos/:owner/:repo/contents/:path — upsert file
 *   POST /api/v2/repos/:owner/:repo/pulls      — open PR (baseBranch/headBranch)
 *   GET  /api/v2/repos/:owner/:repo/actions/workflows/:file/runs — one
 *        workflow's runs, newest first (the medic ci:main-red probe)
 *   GET  /api/v2/repos/:owner/:repo/actions/runs/:id/logs — a run's logs
 *        + failure summary, JSON (the medic fixer rung)
 *
 * This file is deliberately self-contained — no import of `github-app.ts`.
 */

import crypto from "crypto";
import https from "https";
import http from "http";
import { AsyncLocalStorage } from "async_hooks";
import { URL } from "url";

// A credential is bound to its host (host-credential.js, the one definition):
// every GitHub-bound Authorization header below is built by `bearerHeaderFor`,
// which omits it for a Gluecron token. Gluecron-bound calls carry only the
// configured GLUECRON_API_TOKEN, attached in `gluecronApi`.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const hostCredential = require("./host-credential") as {
  isGluecronToken: (token: string) => boolean;
  isGithubToken: (token: string) => boolean;
  githubCredential: (token: string) => string;
  githubAuthHeader: (token: string) => Record<string, string>;
  bearerHeaderFor: (url: string, token: string) => Record<string, string>;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const gitHostConfig = require("./git-host-config") as {
  gitHostBaseUrl: (env?: Record<string, string | undefined>) => string;
  merjaxEnv: (suffix: string, env?: Record<string, string | undefined>) => string | undefined;
};
// Bounded retries, pacing and the read tally (host-read.js, the one definition
// of "a read that did not work is not a missing file").
// eslint-disable-next-line @typescript-eslint/no-require-imports
const hostRead = require("./host-read") as {
  READ_POLICY: { maxAttempts: number; baseDelayMs: number; maxWaitMs: number; concurrency: number; minIntervalMs: number };
  readWithRetry: (
    doRequest: () => Promise<{ status: number; headers?: unknown }>,
    deps?: Record<string, unknown>,
  ) => Promise<{ kind: "ok" | "absent" | "unreadable"; status: number | string | null; attempts: number; response: unknown; error?: string }>;
  usableContent: (payload: unknown, integrity?: boolean) => string | null;
  treeResultOf: (owner: string, repo: string, ref: string, payload: GluecronTreeResponse & { truncated?: boolean }) => FetchTreeResult;
  makeReadDeps: (given: ReadDeps | undefined, host: "gluecron" | "github" | undefined, deadlineMs: number | undefined) => ReadDeps;
  makePacer: (o?: Record<string, unknown>) => { acquire: () => Promise<void>; holdFor: (ms: number) => void };
  makeCoverage: () => {
    attempt: () => void;
    fail: (path: string, status: number | string | null) => void;
    skipped: (n: number) => void;
    result: () => ReadCoverage;
  };
};

/** What a per-file read pass could not read: never folded into "empty". */
export interface ReadCoverage {
  intended: number;
  unread: number;
  /** status code (or "network" / "deadline") -> number of files */
  statuses: Record<string, number>;
  unreadPaths: string[];
}

/** Test seam: inject sleep/now/policy so no test waits on a wall clock. */
export interface ReadDeps {
  /** the path came from the tree listing at this ref: a 404 on it is unreadable, not absent */
  listed?: boolean;
  /** The host the JOB is on (a fact of the job, never discovered): "gluecron" means no request to any GitHub host. */
  host?: "gluecron" | "github";
  /** Date.now()-relative wall-clock deadline: no attempt starts after it, one in flight is abandoned at it */
  deadlineMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  policy?: Partial<{ maxAttempts: number; baseDelayMs: number; maxWaitMs: number; concurrency: number; minIntervalMs: number }>;
  pacer?: { acquire: () => Promise<void>; holdFor: (ms: number) => void };
  /**
   * Opt-in response byte cap for a single-file read (the bounded changed-file read, oversize-read.js).
   * A body whose content-length is over it, or that streams past it, is cut off at the cap and answered as
   * `unreadable` with status 413 (never buffered, never retried). Absent: no cap, as before.
   */
  maxBytes?: number;
}

/** The status a capped read answers with when the body is past the cap (not retried: 413 is not retryable). */
export const RESPONSE_TOO_LARGE = 413;

/**
 * Read a fetch Response body as text, stopping at `maxBytes`: null when the declared length or the streamed
 * bytes pass it (the rest of the body is cancelled, never held).
 */
export async function readCappedText(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > maxBytes) { try { await res.body?.cancel(); } catch { /* error-ok — the body is abandoned */ } return null; }
  if (!res.body) { const t = await res.text(); return Buffer.byteLength(t) > maxBytes ? null : t; }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* error-ok — the body is abandoned */ } return null; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The host of a repository read is a fact the caller states ('github' or
 * 'gluecron'), derived from the repository URL, the stored row or the record it
 * works from. It is never discovered from a credential or a refused ping: a
 * guess let a Gluecron-hosted repo be answered by a same-named GitHub one.
 */
function requireHost(host: unknown, fn: string): "gluecron" | "github" {
  if (host !== "gluecron" && host !== "github") {
    throw new TypeError(`${fn}: a repository read needs an explicit host ("github" or "gluecron")`);
  }
  return host;
}

/**
 * The host of one read: the caller's explicit host, else the host of the
 * "no server credential" scope it runs in (itself stated by the caller). Never
 * the credential's shape: a missing host is an error.
 */
function hostOf(deps: { host?: "gluecron" | "github" }, fn = "read"): "gluecron" | "github" {
  return requireHost(deps.host ?? readScope.getStore()?.host, fn);
}

/** Is this read on a Gluecron-hosted job? Then no request goes to any GitHub host. */
function onGluecron(deps: ReadDeps): boolean {
  return hostOf(deps) === "gluecron";
}

/** Is this read on a GitHub-hosted job? Then the Gluecron host is never consulted (no ping, tree or contents). */
function onlyGitHub(deps: ReadDeps): boolean {
  return hostOf(deps) === "github";
}

function retryDeps(deps: ReadDeps): Record<string, unknown> {
  return { deadlineMs: deps.deadlineMs, policy: deps.policy, sleep: deps.sleep, now: deps.now, onThrottle: (ms: number) => deps.pacer?.holdFor(ms) };
}

const GITHUB_API_TIMEOUT_MS = 60000;

function getBaseUrl(): string {
  const raw = gitHostConfig.gitHostBaseUrl();
  return raw.replace(/\/+$/, "");
}

/**
 * Fetch with timeout using AbortController. Throws on timeout.
 */
function fetchWithTimeout(url: string, options?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timeoutId)
  );
}

/**
 * "No server credential" mode: the ONE definition of the rule that a read on behalf of a
 * customer never uses the operator's own git-host token.
 *
 * `withoutServerCredential(host, supplied, fn)` runs `fn` (and everything it awaits) with:
 *   - host "github": the other host's API is never reached at all (gluecronApi refuses before
 *     any request), so a repository that exists only on the other host is not read and no
 *     Authorization header of ours leaves the box;
 *   - host "gluecron": the git-host API is called with `supplied` when it is a Gluecron
 *     credential, otherwise it is not called (that API is PAT-only), and no GitHub read is
 *     attempted for a repository that lives on the other host;
 *   - never the server token (MERJAX_API_TOKEN, alias GLUECRON_API_TOKEN), whatever the caller passed.
 * The admin/operator path does not enter this scope and keeps today's behaviour. Scoped by
 * async context, not module state (Forbidden #2: nothing is shared between requests).
 */
const readScope = (hostCredential as unknown as {
  readScope: AsyncLocalStorage<{ host: "github" | "gluecron"; supplied: string }>;
}).readScope;

export function withoutServerCredential<T>(host: "github" | "gluecron", supplied: string, fn: () => Promise<T>): Promise<T> {
  return readScope.run({ host, supplied }, fn);
}

function getToken(): string {
  const scope = readScope.getStore();
  if (scope) return scope.host === "gluecron" && hostCredential.isGluecronToken(scope.supplied) ? scope.supplied : "";
  return gitHostConfig.merjaxEnv("API_TOKEN") || "";
}

export function getGithubToken(): string {
  const scope = readScope.getStore();
  if (scope) return scope.host === "github" ? scope.supplied : "";
  return process.env.GITHUB_TOKEN || process.env.GATETEST_GITHUB_TOKEN || "";
}

/**
 * The repository does not exist on the host (or, for a private repo, nothing
 * we may use can see it). A typed result, not a string to sniff: every caller
 * that turns a repo-read failure into customer text asks `isRepoNotFound`
 * first, so a typo'd repo name reads "not found" and never "our credential was
 * rejected" (GT-F.67, ROADMAP KI 112: a typo'd name was answered with the box's
 * dead GITHUB_TOKEN's 401).
 */
export class RepoNotFoundError extends Error {
  readonly code = "repo-not-found";
  readonly httpStatus = 404;
  readonly target: string;
  constructor(owner: string, repo: string, ref: string) {
    const what = !ref || ref === "HEAD" ? "repository not found (check the owner and name)" : "repository or ref not found (check the owner, name and ref)";
    super(what);
    this.name = "RepoNotFoundError";
    this.target = `${owner}/${repo}`;
  }
}

export function isRepoNotFound(err: unknown): err is RepoNotFoundError {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "repo-not-found";
}

/**
 * Why a read of the git host failed, as a typed outcome (AUDIT-4). loadRepoFiles
 * used to turn EVERY failure of the host read into RepoNotFoundError, so a
 * rejected credential, a host outage and a timeout all dead-lettered as
 * "repository or ref not found" (58 of 58 hosted scans, 2026-11-11).
 *   credential_rejected  the host answered 401/403 to the CUSTOMER's credential (an installation or
 *                        customer token, i.e. inside withoutServerCredential): terminal, theirs to fix
 *   server_credential_rejected  the host answered 401/403 to OUR OWN token: an operator problem,
 *                        retryable, and it raises the operator signal (never says "your credential")
 *   no_credential        we hold no git-host credential
 *   host_error           5xx, or 200 with no tree: the host, not the repo
 *   unreachable          network error or timeout
 *   tree_refused         the repo metadata reads (200) but the tree at the ref does not (404)
 *   ref_moved            the commit is no longer the head of the branch it was queued from
 * A plain "not found" with no readable metadata stays RepoNotFoundError.
 */
export type GitHostReadKind =
  | "credential_rejected" | "server_credential_rejected" | "no_credential" | "host_error" | "unreachable" | "tree_refused" | "ref_moved" | "host_busy" | "archive_missing";

/**
 * The ONE definition of whose credential a host read used (Doctrine 4): a read inside
 * withoutServerCredential carries only the caller's credential; a read outside it carries
 * GateTest's own server token. A 401/403 is typed by this, here and nowhere else.
 */
export function refusedCredentialKind(): "credential_rejected" | "server_credential_rejected" {
  return readScope.getStore() ? "credential_rejected" : "server_credential_rejected";
}

/** Kinds that can clear on their own, so the worker retries them instead of dead-lettering. */
const RETRYABLE_KINDS: ReadonlySet<GitHostReadKind> = new Set<GitHostReadKind>(["host_error", "unreachable", "server_credential_rejected", "host_busy"]);

/**
 * The operator signal for a refused SERVER credential: one stable, greppable error line
 * (the customer text never carries the status or any credential).
 */
export function signalServerCredentialRejected(target: string, httpStatus: number): void {
  // eslint-disable-next-line no-console
  console.error(`[operator-signal] git-host-server-credential-rejected target=${target} status=${httpStatus}: GateTest's own git-host token was refused; rotate or fix it (scans are being retried)`);
}

export type RefKind = "commit_sha" | "branch" | "head";

export function refKindOf(ref: string): RefKind {
  if (!ref || ref === "HEAD") return "head";
  return /^[0-9a-f]{40}$/i.test(ref) ? "commit_sha" : "branch";
}

function refLabel(ref: string): string {
  const kind = refKindOf(ref);
  if (kind === "head") return "the default branch head";
  return `${kind === "commit_sha" ? "commit sha" : "branch name"} ${ref}`;
}

export class GitHostReadError extends Error {
  readonly code = "git-host-read-failed";
  readonly kind: GitHostReadKind;
  readonly httpStatus: number;
  readonly refKind: RefKind;
  readonly target: string;
  /** the repository was not read: report "not checked", never a finding or a pass */
  readonly notChecked = true;
  /** true when a later attempt can succeed (the worker retries), false when every attempt fails the same way */
  readonly retryable: boolean;
  constructor(kind: GitHostReadKind, owner: string, repo: string, ref: string, httpStatus: number, detail = "") {
    const t = `${owner}/${repo}`;
    let msg: string;
    if (kind === "credential_rejected") msg = `The git host rejected the credential supplied for ${t} (HTTP ${httpStatus}): check that it still has access to this repository`;
    else if (kind === "server_credential_rejected") msg = `GateTest could not read ${t} just now: its own access to the git host was refused. This is on our side, not a problem with your repository or your credentials, and the scan is being retried`;
    else if (kind === "no_credential") {
      // Under "no server credential" the missing credential is the CUSTOMER's, not ours: say the access this scan has cannot read it.
      msg = readScope.getStore()
        ? `${t} is not readable with the access this scan has: it is private or access was not granted. Sign in as the repository's owner, or install the GateTest App on it`
        : `GateTest has no git-host credential configured, so it could not read ${t}: this is our configuration, not your repository`;
    }
    else if (kind === "host_error") msg = `The git host answered ${httpStatus ? `HTTP ${httpStatus}` : "an unusable response"}${detail ? ` (${detail})` : ""} while reading ${t}: a problem on the host, not a problem with your repository`;
    else if (kind === "unreachable") msg = `The git host could not be reached while reading ${t} (${detail || "network error"}): not a problem with your repository`;
    else if (kind === "host_busy") msg = "Merjax is busy, try again in a minute";
    else if (kind === "archive_missing") msg = `${t} is public but the git host returned no archive for ${refLabel(ref)}: the repository may be empty, so nothing was scored`;
    else if (kind === "tree_refused") msg = `The repository ${t} is readable but the tree at ${refLabel(ref)} was refused or not found (HTTP ${httpStatus})`;
    else msg = `commit ${ref} is no longer the head of ${detail}: it was not scanned (GateTest never scans a different commit than the one queued)`;
    super(msg);
    this.name = "GitHostReadError";
    this.kind = kind;
    this.retryable = RETRYABLE_KINDS.has(kind);
    if (kind === "server_credential_rejected") signalServerCredentialRejected(t, httpStatus);
    this.httpStatus = httpStatus;
    this.refKind = refKindOf(ref);
    this.target = t;
  }
}

export function isGitHostReadError(err: unknown): err is GitHostReadError {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "git-host-read-failed";
}

/** The HTTP status a failed archive read carried (repo-snapshot.js `httpError`), or 0. */
function archiveStatus(err: unknown): number {
  const status = typeof err === "object" && err !== null ? (err as { httpStatus?: unknown }).httpStatus : 0;
  return typeof status === "number" ? status : 0;
}

/**
 * Is `token` a credential for GitHub (route the call there)? A Gluecron token
 * never is, whatever else is configured. The single answer for fetchTree,
 * fetchBlob and every write helper (they each carried their own copy).
 */
function isGitHubToken(token: string): boolean {
  return token !== "" && readsFromGitHub(token);
}

/**
 * Do tree and blob READS go to GitHub for this token? Unlike `isGitHubToken`
 * this is also true for NO token when Gluecron is not configured: the read is
 * then anonymous, and the anonymous GitHub rungs below are the only ones left.
 */
function readsFromGitHub(token: string): boolean {
  if (readScope.getStore()?.host === "gluecron") return false; // a repository on the other host is never read from this one
  if (hostCredential.isGluecronToken(token)) return false;
  return !getToken() || hostCredential.isGithubToken(token);
}

/** The Authorization header for a GitHub request: empty when `token` is not GitHub's. */
function githubAuth(token: string): Record<string, string> {
  return hostCredential.githubAuthHeader(token);
}

interface GluecronApiResponse {
  status: number;
  data: Record<string, unknown>;
  /** response headers (Retry-After is read from here by host-read.js) */
  headers?: Record<string, string | string[] | undefined>;
}

export function httpsJsonRequest(
  baseUrl: string,
  options: https.RequestOptions,
  body?: string,
  limits: { maxBytes?: number } = {},
): Promise<GluecronApiResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(options.path || "/", baseUrl);
    const handler = parsed.protocol === "http:" ? http : https;
    const reqOpts: https.RequestOptions = {
      ...options,
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
      path: parsed.pathname + parsed.search,
    };
    const req = handler.request(reqOpts, (res) => {
      const chunks: Buffer[] = [];
      const cap = limits.maxBytes;
      // Opt-in cap: refuse on the declared length, and count the bytes as they arrive, so a host that
      // claims little and streams a lot is cut off at the cap and never buffered. Answered 413 (terminal).
      const tooLarge = () => {
        res.destroy();
        req.destroy();
        resolve({ status: RESPONSE_TOO_LARGE, data: {}, headers: res.headers });
      };
      if (cap !== undefined && Number(res.headers["content-length"] || 0) > cap) { tooLarge(); return; }
      let seen = 0;
      let cut = false;
      res.on("data", (c) => {
        if (cut) return;
        seen += c.length;
        if (cap !== undefined && seen > cap) { cut = true; chunks.length = 0; tooLarge(); return; }
        chunks.push(c);
      });
      res.on("error", () => { /* error-ok — a destroyed response after the cap; the request already settled */ });
      res.on("end", () => {
        if (cut) return;
        const raw = Buffer.concat(chunks).toString();
        try {
          resolve({ status: res.statusCode || 0, data: JSON.parse(raw), headers: res.headers });
        } catch {
          resolve({ status: res.statusCode || 0, data: { raw }, headers: res.headers });
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(60000, () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Gluecron HTTP helper analogous to `githubApi`.
 *
 * @param method  HTTP method ("GET" | "POST" | "PUT" | "PATCH" | "DELETE")
 * @param path    Path relative to base URL (must start with "/api/...")
 * @param body    Optional JSON body
 * @returns       { status, data }
 */
export async function gluecronApi(
  method: string,
  path: string,
  body?: Record<string, unknown>,
  limits?: { maxBytes?: number },
): Promise<GluecronApiResponse> {
  const scope = readScope.getStore();
  if (scope?.host === "github") throw new Error("the git host was not consulted: a github repository is read without the server credential");
  const token = getToken();
  const baseUrl = getBaseUrl();
  const payload = body ? JSON.stringify(body) : undefined;
  const headers: Record<string, string> = {
    "User-Agent": "GateTest/1.2.0 (+gluecron)",
    Accept: "application/json",
  };
  // Bound to the destination actually requested: a path such as "//other.host/x"
  // resolves to another origin, and the credential is then withheld.
  Object.assign(headers, hostCredential.bearerHeaderFor(new URL(path, baseUrl).href, token));
  if (payload) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(payload));
  }
  return httpsJsonRequest(baseUrl, { path, method, headers }, payload, limits);
}

// ── Auth resolution ────────────────────────────────────
// Replaces `resolveGithubToken`. Since Gluecron is PAT-only, this is much
// simpler: confirm the token is present, then ping the repo to confirm
// access. Returns a shape compatible with TokenResolution so call sites
// can swap with minimal diffs.

type GluecronAuthSource ="gluecron" | "github-pat" | "github-app" | "none";

interface GluecronTokenResolution {
  token: string | null;
  source: GluecronAuthSource;
  error?: string;
  /** the host refused GateTest's OWN token (an operator problem: retryable, never the customer's fault) */
  serverCredentialRejected?: boolean;
}

type InstallationLookup = (owner: string, repo: string) => Promise<{ token: string | null }>;

/** The GitHub App installation token for a repo, or "" when none can be minted (never throws). */
async function githubInstallationToken(owner: string, repo: string, lookup?: InstallationLookup): Promise<string> {
  try {
    const fn = lookup || (require("./github-app") as { installationTokenForRepo: InstallationLookup }).installationTokenForRepo;
    const r = await fn(owner, repo);
    return r && r.token ? r.token : "";
  } catch {
    // error-ok: no App configured or not installed reads as "no installation"; the PAT / anonymous path follows.
    return "";
  }
}

/**
 * Resolve the credential for a specific repo ON ITS OWN HOST. `opts.host` is
 * required ('github' | 'gluecron'): the caller states it from the repository URL
 * (repo-url.js), a stored row or the record it works from, and a missing one
 * throws. 'gluecron' pings GET /api/v2/repos/{owner}/{repo} with the Gluecron
 * token and never falls back to GitHub (resolveGluecronJobAuth); 'github' never
 * contacts Gluecron and returns the GitHub credential, or none for a public repo.
 */
export async function resolveRepoAuth(
  owner: string,
  repo: string,
  opts: { host: "gluecron" | "github"; readDeps?: ReadDeps; installationTokenForRepo?: InstallationLookup },
): Promise<GluecronTokenResolution> {
  const host = hostOf({ host: opts && opts.host }, "resolveRepoAuth");
  if (host === "gluecron") return resolveGluecronJobAuth(owner, repo, opts.readDeps || {});
  const scope = readScope.getStore();
  if (scope) {
    const supplied = scope.host === "github" ? scope.supplied : "";
    return supplied
      ? { token: supplied, source: "github-pat" }
      : { token: null, source: "none", error: "Anonymous scope: server credentials withheld; only a public repository can be read." };
  }
  // A GitHub-hosted job: the Gluecron host is never pinged (the customer's
  // owner/repo must not be sent to another platform, nor a same-named Gluecron
  // repo supply the content). The GitHub credential, or anonymous for a public repo.
  // The App installation that covers the repository comes first: the box-wide PAT is dead (ROADMAP KI 112), so a
  // set PAT must never shadow a working installation. The PAT stays the fallback (self-hosted server, no installation).
  const inst = await githubInstallationToken(owner, repo, opts.installationTokenForRepo);
  if (inst) return { token: inst, source: "github-app" };
  const pat = process.env.GITHUB_TOKEN || process.env.GATETEST_GITHUB_TOKEN || "";
  return pat ? { token: pat, source: "github-pat" } : { token: null, source: "none", error: "No GitHub token configured (GITHUB_TOKEN); only a public repository can be read." };
}

/**
 * Auth for a job that is ON Gluecron: the host is a fact of the job, so this
 * never falls back to a GitHub credential and never lets a refused ping turn
 * the scan into a GitHub scan of a same-named repository.
 *   200                    -> the token
 *   429 / 5xx / network    -> retried (host-read policy); still refused -> the token
 *                             is returned anyway and the tree read, which retries
 *                             under the same policy, fails honestly (unreadable)
 *   404                    -> not found, said by Gluecron
 *   401 / 403              -> an auth error naming the host
 *   no token configured    -> an error naming the host
 */
async function resolveGluecronJobAuth(owner: string, repo: string, deps: ReadDeps): Promise<GluecronTokenResolution> {
  const glcToken = getToken();
  if (!glcToken) return { token: null, source: "none", error: "No Merjax token configured (MERJAX_API_TOKEN; GLUECRON_API_TOKEN still works); this repository is hosted on Merjax and is never read from another host." };
  const ping = await hostRead.readWithRetry(
    () => gluecronApi("GET", `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`),
    retryDeps(deps),
  );
  if (ping.kind === "ok") return { token: glcToken, source: "gluecron" };
  if (ping.kind === "absent") return { token: null, source: "none", error: `repository not found on Merjax (check the owner and name): ${owner}/${repo}` };
  if (ping.status === 401 || ping.status === 403) {
    // Whose credential was refused is decided in one place (refusedCredentialKind), as for the tree read.
    if (refusedCredentialKind() === "credential_rejected") {
      return { token: null, source: "none", error: `The git host rejected the credential supplied for ${owner}/${repo} (HTTP ${ping.status}): check that it still has access to this repository` };
    }
    signalServerCredentialRejected(`${owner}/${repo}`, ping.status);
    return { token: null, source: "none", serverCredentialRejected: true, error: `GateTest could not read ${owner}/${repo} just now: its own access to the git host was refused. This is on our side, not a problem with your repository, and the scan is being retried` };
  }
  return { token: glcToken, source: "gluecron" };
}

// ── High-level helpers ─────────────────────────────────
// These wrap the raw endpoints so callers in scan/run, scan/fix, and
// scan-executor don't have to remember the exact path shapes.

interface GluecronTreeResponse {
  tree?: Array<{ path: string; type: string; sha?: string; size?: number }>;
  truncated?: boolean;
  totalCount?: number;
}

/**
 * Fetch recursive tree of a ref, returning array of blob paths.
 * `token` is accepted for API parity with the GitHub helpers but the
 * actual auth comes from GLUECRON_API_TOKEN — a future refactor may
 * thread token-per-call through, today it's env-global.
 */
interface FetchTreeResult {
  paths: string[];
  truncated: boolean;
  /** true when an archive stream stopped at an entry boundary with no end-of-archive zero blocks */
  endMissing?: boolean;
  warning: string | null;
}

const TREE_SIZE_WARN_THRESHOLD = 50_000;

// ── Credential-free public snapshot (KI #100/#101 root-cause fix) ─────────
// When every git-host credential fails (or none is configured), a PUBLIC repo
// is still readable anonymously as a tarball — see repo-snapshot.js. This is
// the LAST resort, tried after GitHub-token and Gluecron paths, so private
// repos and configured hosts behave exactly as before.
//
// The memo below is a correctness-neutral cache, not state: fetchTree and the
// N fetchBlob calls that follow it within one scan must not each re-download
// the archive. Losing the memo (cold start, TTL expiry) only costs a repeat
// download; the answer never changes. Bounded: 16 entries, 2-minute TTL.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const repoSnapshot = require("./repo-snapshot") as {
  fetchPublicRepoSnapshot: (
    owner: string,
    repo: string,
    ref?: string,
    opts?: { token?: string; maxFiles?: number },
  ) => Promise<{ paths: string[]; contents: Map<string, string>; truncated: boolean; warning: string | null; source: string }>;
  fetchGluecronArchiveSnapshot: (
    owner: string,
    repo: string,
    ref: string,
    opts: { baseUrl: string; token?: string; retry?: Record<string, unknown>; maxFiles?: number },
  ) => Promise<{ paths: string[]; contents: Map<string, string>; truncated: boolean; warning: string | null; source: string }>;
  snapshotDigestsComplete: (snap: { truncated: boolean; endMissing?: boolean }, streamed: boolean) => boolean;
  fetchPublicGitlabSnapshot: (
    projectPath: string,
    ref: string,
    opts?: { maxFiles?: number },
  ) => Promise<{ paths: string[]; contents: Map<string, string>; truncated: boolean; warning: string | null; source: string }>;
};
type Snapshot = Awaited<ReturnType<typeof repoSnapshot.fetchPublicRepoSnapshot>>;
// A Merjax archive read keeps its text on disk (snapshot-spool.js): `contents` then reads one file at a time, and `sizeOf`
// answers "how many bytes" without reading. The web process never holds the repository's source in its heap.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const snapshotSpool = require("./snapshot-spool") as {
  lazyFile: (rel: string, spool: unknown) => { path: string; content: string };
};
type SpooledSnapshot = { contents: { sizeOf?: (p: string) => number | undefined }; spool?: unknown; dispose?: () => void };
const SNAPSHOT_TTL_MS = 120_000;
const SNAPSHOT_FAIL_TTL_MS = 30_000;
const SNAPSHOT_MEMO_MAX = 16;
const snapshotMemo = new Map<string, { expires: number; promise: Promise<Snapshot> }>();

function publicSnapshot(owner: string, repo: string, ref: string): Promise<Snapshot> {
  // The anonymous archive is GitHub's: a repository on the other host is never read from it.
  if (readScope.getStore()?.host === "gluecron") return Promise.reject(new Error("no anonymous archive for a repository on this git host"));
  const key = `${owner}/${repo}@${ref || "HEAD"}`;
  const now = Date.now();
  const hit = snapshotMemo.get(key);
  if (hit && hit.expires > now) return hit.promise;
  if (snapshotMemo.size >= SNAPSHOT_MEMO_MAX) {
    const oldest = [...snapshotMemo.entries()].sort((a, b) => a[1].expires - b[1].expires)[0];
    if (oldest) snapshotMemo.delete(oldest[0]);
  }
  const promise = repoSnapshot.fetchPublicRepoSnapshot(owner, repo, ref || "HEAD");
  snapshotMemo.set(key, { expires: now + SNAPSHOT_TTL_MS, promise });
  // A failed download is memoised only briefly: long enough that the 200
  // fetchBlob calls of ONE scan share a single failed attempt (an archive over
  // the snapshot cap is refused deterministically, and re-downloading 40 MB
  // per blob is how a scan of this repository would move 8 GB), short enough
  // that a transient network failure is retried by the next scan.
  promise.catch(() => snapshotMemo.set(key, { expires: Date.now() + SNAPSHOT_FAIL_TTL_MS, promise }));
  return promise;
}

/**
 * Name the cause of a failed GitHub tree read in terms the reader can act on,
 * and — critically — say WHOSE fault it is. A 401 is our credential, not the
 * customer's repo; sending them to check their URL wastes their time and hides
 * an outage from us.
 */
function describeGithubTreeFailure(status: number): string {
  if (status === 401)
    return "GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration, not your repository";
  if (status === 403)
    return "GitHub refused the request (403) — GateTest's credential lacks access or the API rate limit is exhausted";
  if (status === 404)
    return "GitHub returned 404 — the repository does not exist, is private, or GateTest's credential cannot see it";
  if (status >= 500) return `GitHub is returning ${status} — upstream outage, not a problem with your repository`;
  return `GitHub returned ${status}`;
}

/** Compose the final "we could not read the tree" message from both attempts. */
function treeUnreadable(
  owner: string,
  repo: string,
  githubFailure: string | null,
  fallbackFailure: string,
): string {
  const cause = githubFailure ? `${githubFailure}; fallback ${fallbackFailure}` : fallbackFailure;
  return `Could not read the file tree for ${owner}/${repo}: ${cause}`;
}

type HostOutcome = { kind: GitHostReadKind | "not_found"; status: number; detail: string };

/** What a git-host HTTP status means for a read, before any second probe. */
function outcomeOfStatus(status: number): HostOutcome {
  if (status === 401 || status === 403) return { kind: refusedCredentialKind(), status, detail: "" };
  if (status === 404) return { kind: "not_found", status, detail: "" };
  return { kind: "host_error", status, detail: "" };
}

/**
 * The error a failed git-host tree read throws: typed for every cause except a
 * 404, which stays a plain Error carrying the composed text until
 * loadRepoFiles has had the chance to tell "not found" from "readable but the
 * tree was refused" (one metadata probe, failure path only).
 */
function hostReadError(
  owner: string,
  repo: string,
  ref: string,
  outcome: { kind: GitHostReadKind | "not_found"; status: number; detail: string } | null,
  composed: string,
): Error {
  if (outcome && outcome.kind !== "not_found") {
    return new GitHostReadError(outcome.kind, owner, repo, ref, outcome.status, outcome.detail);
  }
  const err = new Error(composed) as Error & { hostNotFound?: boolean };
  err.hostNotFound = outcome !== null;
  return err;
}

/** GitHub REST headers — anonymous when `token` is empty. */
function githubHeaders(token: string): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json" };
  Object.assign(headers, githubAuth(token));
  return headers;
}

/**
 * Generic GitHub REST GET with the same bearer→anonymous retry as
 * `attemptGithubBaseBranchSha` below (issue #651): on 401/403 from a
 * credentialed request, retry the identical path with no Authorization
 * header before giving up. Factored out here (#729/testing-page fix) so
 * callers outside this module reading a PUBLIC repo — e.g. the /testing
 * page's PR list — get the same fix without re-deriving it. A refused or
 * stale box credential must never make a public repo look unreachable or
 * missing; the caller is responsible for interpreting the final response
 * (status, rate-limit headers) since that meaning is caller-specific.
 */
export async function githubGetWithAnonymousFallback(
  path: string,
  token: string,
): Promise<{ res: Response; usedAnonymous: boolean }> {
  const bearerRes = await fetchWithTimeout(`https://api.github.com${path}`, {
    headers: githubHeaders(token),
  });
  if (!token || bearerRes.ok || (bearerRes.status !== 401 && bearerRes.status !== 403)) {
    return { res: bearerRes, usedAnonymous: !token };
  }
  const anonRes = await fetchWithTimeout(`https://api.github.com${path}`, {
    headers: githubHeaders(""),
  });
  return { res: anonRes, usedAnonymous: true };
}

/**
 * Anonymous GitHub tree read — the rung between "every credential failed and
 * the public archive failed too" and "give up", for a PUBLIC repository.
 *
 * 2026-09-25: the production readiness probe reported "could not read repo
 * file tree" on every run for its canary (this repository, public). The
 * archive rungs failed honestly — its tarball is over the 40 MB snapshot cap
 * — and the only remaining rung was the tree API with the box's refused
 * token (401). Nothing ever asked GitHub the question a stranger can ask for
 * free: `GET /git/trees/{ref}?recursive=1` with no Authorization header.
 * That call has no size cap and answers for every public repo; it is metered
 * (60/h per IP), which is why it is tried LAST, not first. A private repo
 * answers 404 here and the composed error still names our 401 as the cause.
 */
async function anonymousGithubTree(owner: string, repo: string, ref: string): Promise<FetchTreeResult> {
  const res = await fetchWithTimeout(
    `https://api.github.com/repos/${owner}/${repo}/git/trees/${ref}?recursive=1`,
    { headers: githubHeaders("") },
  );
  if (!res.ok) throw new Error(describeGithubTreeFailure(res.status));
  const data = (await res.json()) as { tree?: Array<{ path: string; type: string }>; truncated?: boolean };
  const paths = (data.tree || []).filter((f) => f.type === "blob").map((f) => f.path);
  const truncated = data.truncated === true;
  const warning = truncated
    ? `Repository tree exceeded GitHub's single-response limit (~100k entries) and no credential is available for the per-directory walk — enumerated ${paths.length} file(s); more exist and were not scanned.`
    : null;
  return { paths, truncated, warning };
}

/** The Gluecron tree read: the payload, or why there is none. Retried (Retry-After honoured, capped); never an empty repo. */
async function readGluecronTree(
  owner: string,
  repo: string,
  ref: string,
  deps: ReadDeps,
): Promise<{ payload: (GluecronTreeResponse & { truncated?: boolean }) | null; failure: string | null; outcome: HostOutcome | null }> {
  if (!getToken()) return { payload: null, failure: "no Merjax token configured", outcome: { kind: "no_credential", status: 0, detail: "" } };
  try {
    const read = await hostRead.readWithRetry(
      () => gluecronApi(
        "GET",
        `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tree/${encodeURIComponent(ref)}?recursive=1`,
      ),
      retryDeps(deps),
    );
    if (read.kind !== "ok") {
      const after = read.attempts > 1 ? ` after ${read.attempts} attempts` : "";
      if (typeof read.status === "number" && read.status > 0) {
        return { payload: null, failure: `git host returned HTTP ${read.status}${after}`, outcome: { ...outcomeOfStatus(read.status), detail: after.trim() } };
      }
      const why = read.error || "network error";
      return { payload: null, failure: `git host unreachable (${why})${after}`, outcome: { kind: "unreachable", status: 0, detail: /timeout|timed out|abort|deadline/i.test(why) ? "timed out" : why } };
    }
    const payload = (read.response as GluecronApiResponse).data as unknown as GluecronTreeResponse & { truncated?: boolean };
    if (payload.tree) return { payload, failure: null, outcome: null };
    return { payload: null, failure: "git host returned no tree", outcome: { kind: "host_error", status: 200, detail: "no tree in the response" } };
  } catch (err) {
    const why = err instanceof Error ? err.message : "network error";
    return { payload: null, failure: `git host unreachable (${why})`, outcome: { kind: "unreachable", status: 0, detail: /timeout|timed out|abort/i.test(why) ? "timed out" : why } };
  }
}

/**
 * Detailed tree fetch — returns paths PLUS truncation metadata so
 * callers can surface a "we may have missed files" warning to the
 * customer instead of silently losing coverage.
 *
 * Manifest #19 / Known Issue #24 fix: GitHub's git/trees endpoint
 * returns up to ~100k entries in one shot; beyond that it sets
 * `truncated: true`. Previously we read the partial list as if it
 * were the full tree — silently dropping files. Now we detect that
 * state and fall back to `github-tree-walker.js`'s per-directory
 * Contents-API walk, which never truncates a single directory but is
 * itself budget-bounded (call count + wall-clock time) so a truly
 * enormous monorepo can't hang a serverless function or exhaust the
 * rate limit — if even the fallback can't finish, the honest partial
 * result and warning are what's returned, never silent completeness.
 */
async function fetchTreeWithMetadata(
  owner: string,
  repo: string,
  ref: string,
  token: string,
  deps: ReadDeps = {},
): Promise<FetchTreeResult> {
  // A Gluecron-hosted repo is read from Gluecron alone: no request to any GitHub
  // host (a same-named public repo could supply the content, and the owner/repo
  // names would leak to a third party).
  const gluecronHosted = onGluecron(deps);
  const isGitHub = onlyGitHub(deps);

  // Why the tree fetch failed, if it did. An unreadable tree and a genuinely
  // empty repo are DIFFERENT states, and conflating them told customers
  // "your repo appears to be empty" when the real cause was our own dead
  // credential — a lie that survived 10 days in production because the
  // message pointed the reader at the wrong system (Bible Forbidden #16).
  let githubFailure: string | null = null;

  if (isGitHub && token) {
    try {
      // 429 / 5xx / network error are retried with bounded backoff
      // (host-read.js); a tree that stays unreadable is a failure below, never
      // an empty repository.
      const ghRead = await hostRead.readWithRetry(
        () => fetchWithTimeout(
          `https://api.github.com/repos/${owner}/${repo}/git/trees/${ref}?recursive=1`,
          {
            headers: {
              ...githubAuth(token),
              "User-Agent": "GateTest",
              Accept: "application/vnd.github.v3+json",
            },
          },
        ),
        retryDeps(deps),
      );
      if (ghRead.kind === "unreadable" && ghRead.response === null) {
        throw new Error(ghRead.error || "network error");
      }
      const ghRes = ghRead.response as Response;
      if (!ghRes.ok) {
        githubFailure = describeGithubTreeFailure(ghRes.status);
        // eslint-disable-next-line no-console
        console.error(
          `[fetchTree] ${owner}/${repo}@${ref}: GitHub ${ghRes.status} — ${githubFailure}`,
        );
      }
      if (ghRes.ok) {
        const ghData = (await ghRes.json()) as {
          tree?: Array<{ path: string; type: string }>;
          truncated?: boolean;
        };
        const paths = (ghData.tree || [])
          .filter((f) => f.type === "blob")
          .map((f) => f.path);
        const truncated = ghData.truncated === true;
        let warning: string | null = null;
        if (truncated) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { walkGithubTree } = require("./github-tree-walker");
          const walked = await walkGithubTree({ owner, repo, ref, token });
          if (walked.truncated) {
            warning = `Repository tree exceeded GitHub's single-response limit (~100k entries), and the per-directory fallback walk also hit its own budget (${walked.callsUsed} directory calls, ${walked.elapsedMs}ms). Enumerated ${walked.paths.length} file(s); more exist but were not found. Scans may miss findings in unenumerated paths.`;
          } else {
            warning = `Repository tree exceeded GitHub's single-response limit (~100k entries) — recovered the full tree via a per-directory fallback walk (${walked.callsUsed} directory calls). All ${walked.paths.length} file(s) enumerated.`;
          }
          // eslint-disable-next-line no-console
          console.warn(`[fetchTree] ${owner}/${repo}@${ref}: ${warning}`);
          return { paths: walked.paths, truncated: walked.truncated, warning };
        } else if (paths.length > TREE_SIZE_WARN_THRESHOLD) {
          warning = `Repository has ${paths.length} files — large repos may exceed Vercel function memory + time budgets. Consider scoping via .gatetestignore.`;
        }
        return { paths, truncated, warning };
      }
    } catch (err) {
      githubFailure = `GitHub API unreachable (${err instanceof Error ? err.message : "network error"})`;
      // eslint-disable-next-line no-console
      console.error(`[fetchTree] ${owner}/${repo}@${ref}: ${githubFailure}`);
      /* fall through to gluecron */
    }
  }

  // A GitHub-hosted repository consults no second host (the messages name only GitHub).
  const gl = onlyGitHub(deps) ? { payload: null, failure: null, outcome: null } : await readGluecronTree(owner, repo, ref, deps);
  const payload = gl.payload;
  const gluecronFailure = gl.failure;
  const hostOutcome = gl.outcome;
  if (!payload && gluecronHosted) {
    throw hostReadError(owner, repo, ref, hostOutcome, treeUnreadable(owner, repo, githubFailure, gluecronFailure || "git host returned no tree"));
  }
  if (!payload) {
    const viaGluecron = gluecronFailure ? `${gluecronFailure}; ` : "";
    // Both credentialed hosts failed. A PUBLIC repo is still readable
    // anonymously — try the archive before giving up. Throwing is the honest
    // outcome when that fails too: callers already wrap this in try/catch and
    // surface the reason, whereas returning [] silently becomes "this repo is
    // empty" downstream. A genuinely empty repo still returns 200 with an
    // empty tree above and is unaffected.
    try {
      const snap = await publicSnapshot(owner, repo, ref);
      // eslint-disable-next-line no-console
      console.warn(
        `[fetchTree] ${owner}/${repo}@${ref}: served from anonymous public archive (${snap.paths.length} paths) — git-host credentials failed: ${githubFailure || "no GitHub token"}; ${gluecronFailure}`,
      );
      return { paths: snap.paths, truncated: snap.truncated, warning: snap.warning };
    } catch (snapErr) {
      const snapMsg = snapErr instanceof Error ? snapErr.message : "public archive unavailable";
      if (!isGitHub) throw hostReadError(owner, repo, ref, hostOutcome, treeUnreadable(owner, repo, githubFailure, `${viaGluecron}${snapMsg}`));
      // The archive is the wrong tool for a public repo over the snapshot cap;
      // the tree API has no such cap and answers anonymously — see
      // anonymousGithubTree() for why this is the last rung, not the first.
      try {
        const anon = await anonymousGithubTree(owner, repo, ref);
        console.warn(
          `[fetchTree] ${owner}/${repo}@${ref}: served from the anonymous GitHub tree API (${anon.paths.length} paths) — git-host credentials failed: ${githubFailure || "no GitHub token"}; ${viaGluecron}${snapMsg}`,
        );
        return anon;
      } catch (anonErr) {
        const anonMsg = anonErr instanceof Error ? anonErr.message : "anonymous tree read failed";
        throw new Error(treeUnreadable(owner, repo, githubFailure, `${viaGluecron}${snapMsg}; anonymous tree read: ${anonMsg}`));
      }
    }
  }
  return hostRead.treeResultOf(owner, repo, ref, payload);
}

/**
 * The head COMMIT sha of a branch on the git host, from the commits listing
 * (GET /api/v2/repos/:o/:r/commits?ref=<branch>&limit=1 answers a JSON array of
 * { sha, message, author, authorEmail, date, parentShas, attribution }; the first
 * item is the head). Never from a tree response: the host's tree has no top-level
 * `sha`, so a "sha" read from it is a blob or tree entry's, which the host refuses
 * as a revision (404 by design) and which is no base for a branch either.
 */
async function readBranchHeadCommit(
  owner: string,
  repo: string,
  branch: string,
): Promise<{ sha: string } | { reason: string; status: number }> {
  const res = await gluecronApi(
    "GET",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?ref=${encodeURIComponent(branch)}&limit=1`,
  );
  if (res.status < 200 || res.status >= 300) {
    return { status: res.status, reason: `Merjax commits listing returned HTTP ${res.status}` };
  }
  const list = res.data as unknown;
  const first = Array.isArray(list) ? (list[0] as { sha?: unknown } | undefined) : undefined;
  if (!first || typeof first.sha !== "string") {
    return { status: res.status, reason: `Merjax commits listing returned no commit (HTTP ${res.status})` };
  }
  if (!/^[0-9a-f]{40}$/i.test(first.sha)) {
    return { status: res.status, reason: `Merjax commits listing returned a value that is not a commit sha (HTTP ${res.status})` };
  }
  return { sha: first.sha.toLowerCase() };
}

/**
 * The parent shas of one commit, from the host that holds it (Merjax: the commits listing's
 * `parentShas`; GitHub: GET /commits/:sha `parents`). Read-only. Never throws: `{ reason }` names why
 * the parents are not known, so the caller can say "not checked" instead of guessing a single parent.
 */
export async function fetchCommitParents(
  owner: string,
  repo: string,
  sha: string,
  token: string,
  host: "github" | "gluecron",  // retired-ok: compatibility identifier
): Promise<{ parents: string[] } | { reason: string }> {
  try {
    if (host === "gluecron") {  // retired-ok: compatibility identifier
      const res = await gluecronApi("GET", `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?ref=${encodeURIComponent(sha)}&limit=1`);  // retired-ok: compatibility identifier
      if (res.status < 200 || res.status >= 300) return { reason: describeHttpFailure("Merjax", res.status) };
      const first = Array.isArray(res.data) ? (res.data[0] as { sha?: unknown; parentShas?: unknown } | undefined) : undefined;
      if (!first || String(first.sha).toLowerCase() !== sha.toLowerCase() || !Array.isArray(first.parentShas)) return { reason: "Merjax commits listing did not return this commit's parents" };
      return { parents: first.parentShas.filter((p): p is string => typeof p === "string" && /^[0-9a-f]{40}$/i.test(p)) };
    }
    const headers: Record<string, string> = { "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json", ...githubAuth(token) };
    const res = await fetchWithTimeout(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`, { headers });
    if (!res.ok) return { reason: describeHttpFailure("GitHub", res.status) };
    const data = (await res.json()) as { parents?: Array<{ sha?: unknown }> };
    if (!Array.isArray(data.parents)) return { reason: "GitHub returned the commit with no parents field" };
    return { parents: data.parents.map((p) => p.sha).filter((p): p is string => typeof p === "string" && /^[0-9a-f]{40}$/i.test(p)) };
  } catch (err) { // error-ok: a failed parent read is reported as `reason`, never thrown
    return { reason: describeThrown(host === "github" ? "GitHub" : "Merjax", err) };
  }
}

/** Merjax: how far down the target branch's history a commit is looked for (pages of 100). */
const MERJAX_ANCESTRY_PAGE = 100;
const MERJAX_ANCESTRY_PAGES = 5;

/**
 * Is `sha` ON the target branch: the branch's tip, or an ancestor of it? Only a PROVEN yes may narrow a
 * scan (diff-scope.js baseForMergeHead), so the answer is `{ onTarget: true }` only when the host showed
 * it, `{ onTarget: false }` when the host showed it is not, and `{ reason }` for everything else.
 * Never throws.
 *  - GitHub: `GET /compare/{sha}...{branch}`; `identical` or `ahead` means the branch contains the commit.
 *  - Merjax has no compare or merge-base route (read 2026-11-21): the branch tip is read, and the commit
 *    is looked for in its first 500 commits (`/commits?ref=<tip>&limit&offset`). Found is proof; not found
 *    is `{ reason }` (a deeper ancestor is unproven, so it is never narrowed): `onTarget: false` is not
 *    claimed on Merjax.
 */
export async function fetchCommitOnBranch(
  owner: string,
  repo: string,
  sha: string,
  branch: string,
  token: string,
  host: "github" | "gluecron",  // retired-ok: compatibility identifier
): Promise<{ onTarget: boolean } | { reason: string }> {
  try {
    if (host === "github") {
      const headers: Record<string, string> = { "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json", ...githubAuth(token) };
      const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(branch)}?per_page=1`;
      const res = await fetchWithTimeout(url, { headers });
      if (!res.ok) return { reason: describeHttpFailure("GitHub", res.status) };
      const status = ((await res.json()) as { status?: unknown }).status;
      if (status === "identical" || status === "ahead") return { onTarget: true };
      if (status === "behind" || status === "diverged") return { onTarget: false };
      return { reason: "GitHub compare returned no usable status" };
    }
    const tip = await readBranchHeadCommit(owner, repo, branch);
    if (!("sha" in tip)) return { reason: tip.reason };
    const want = sha.toLowerCase();
    if (tip.sha === want) return { onTarget: true };
    const base = `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?ref=${encodeURIComponent(tip.sha)}&limit=${MERJAX_ANCESTRY_PAGE}`;
    for (let page = 0; page < MERJAX_ANCESTRY_PAGES; page++) {
      const res = await gluecronApi("GET", `${base}&offset=${page * MERJAX_ANCESTRY_PAGE}`);  // retired-ok: compatibility identifier
      if (res.status < 200 || res.status >= 300) return { reason: describeHttpFailure("Merjax", res.status) };
      if (!Array.isArray(res.data)) return { reason: "Merjax commits listing was not a list" };
      const list = res.data as Array<{ sha?: unknown }>;
      if (list.some((c) => typeof c.sha === "string" && c.sha.toLowerCase() === want)) return { onTarget: true };
      if (list.length < MERJAX_ANCESTRY_PAGE) break;
    }
    return { reason: `commit ${want.slice(0, 7)} not found in the first ${MERJAX_ANCESTRY_PAGE * MERJAX_ANCESTRY_PAGES} commits of ${branch}` };
  } catch (err) { // error-ok: a failed ancestry read is reported as `reason`, never thrown
    return { reason: describeThrown(host === "github" ? "GitHub" : "Merjax", err) };
  }
}

/** What the free scan may do with a Merjax URL: only a repository the host itself calls public is read. */
export type PublicMerjaxGate =
  | { state: "public"; ref: string; defaultBranch: string }
  | { state: "empty"; defaultBranch: string }
  | { state: "busy" }
  | { state: "private" };

/**
 * Is this Merjax repository public, and what is its head? The free scan's one gate (Doctrine 1: unknown is private).
 * GET /api/v2/repos/:owner/:repo answers anonymously: 200 with `isPrivate === false` is public and NOTHING else is
 * (a 404, a 5xx, a timeout, a missing field or an unparseable body all read as private); 429 is the host's limit,
 * said as busy, never as a pass. The head is the default branch's newest commit, so the archive is asked for a
 * full sha; a branch with no commit is an empty repository. Runs with no credential on any rung.
 */
export function gatePublicMerjaxRepo(owner: string, repo: string): Promise<PublicMerjaxGate> {
  return readScope.run({ host: "gluecron", supplied: "" }, async (): Promise<PublicMerjaxGate> => {  // retired-ok: compatibility identifier
    try {
      const meta = await gluecronApi("GET", `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);  // retired-ok: compatibility identifier
      if (meta.status === 429) return { state: "busy" };
      const data = meta.data as { isPrivate?: unknown; defaultBranch?: unknown } | null;
      if (meta.status !== 200 || !data || typeof data !== "object" || data.isPrivate !== false) return { state: "private" };
      const branch = typeof data.defaultBranch === "string" && /^[A-Za-z0-9._\/-]{1,255}$/.test(data.defaultBranch) ? data.defaultBranch : "main";
      const commits = await gluecronApi("GET", `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?ref=${encodeURIComponent(branch)}&limit=1`);  // retired-ok: compatibility identifier
      if (commits.status === 429) return { state: "busy" };
      if (commits.status === 200 && Array.isArray(commits.data) && commits.data.length === 0) return { state: "empty", defaultBranch: branch };
      const first = Array.isArray(commits.data) ? (commits.data[0] as { sha?: unknown } | undefined) : undefined;
      // The head could not be named (the listing refused): ask the archive for the branch itself rather than guess a sha.
      const sha = first && typeof first.sha === "string" && /^[0-9a-f]{40}$/i.test(first.sha) ? first.sha.toLowerCase() : "";
      return { state: "public", ref: sha || branch, defaultBranch: branch };
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`[merjax-public-gate] ${owner}/${repo}: ${err instanceof Error ? err.message : "failed"}`);
      return { state: "private" };
    }
  });
}

export async function fetchTree(
  owner: string,
  repo: string,
  ref: string,
  token: string,
  opts: { host: "gluecron" | "github" },
): Promise<string[]> {
  const result = await fetchTreeWithMetadata(owner, repo, ref, token, { host: hostOf({ host: opts && opts.host }, "fetchTree") });
  return result.paths;
}

interface GluecronContentsResponse {
  content?: string;
  encoding?: string;
  sha?: string;
  size?: number;
  path?: string;
}

/** The three answers a single file read can have (host-read.js): never two. */
export interface BlobRead {
  state: "ok" | "absent" | "unreadable";
  content: string;
  /** HTTP status of the refusal when unreadable; null for a network error / timeout; "200-invalid" for a 200 whose body is not usable content; "deadline" */
  status: number | string | null;
}

/**
 * Read a single blob with the three-state answer. "absent" is only ever a real
 * 404 (or a host that answered fine but has no such content); a refused or
 * failed read (429, 5xx, timeout, network error) is "unreadable" after bounded
 * retries, so a caller can count it instead of treating it as an empty file.
 */
type BlobAttempt = { content: string } | { failure: { status: number | string | null } | null };

/** One credentialed GitHub contents read: content, or the refusal (null = a 404, nothing refused). */
async function readBlobFromGitHub(owner: string, repo: string, filePath: string, ref: string, token: string, deps: ReadDeps): Promise<BlobAttempt> {
  const gh = await hostRead.readWithRetry(
    () => paced(deps, async () => {
      const res = await fetchWithTimeout(
        `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${ref}`,
        { headers: { ...githubAuth(token), "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json" } },
      );
      if (deps.maxBytes === undefined || !res.ok) return res;
      // Capped read: the body is read under the cap, then served to the same .json() below.
      const text = await readCappedText(res, deps.maxBytes);
      if (text === null) return { status: RESPONSE_TOO_LARGE, headers: res.headers, json: async () => null } as unknown as Response;
      return { status: res.status, ok: true, headers: res.headers, json: async () => JSON.parse(text) } as unknown as Response;
    }),
    retryDeps(deps),
  );
  if (gh.kind === "ok") {
    let ghData: { content?: unknown; encoding?: unknown } | null = null;
    try { ghData = await (gh.response as Response).json() as { content?: unknown; encoding?: unknown }; } catch { ghData = null; }
    const usable = hostRead.usableContent(ghData);
    if (usable !== null) return { content: usable };
    // A 200 that is not usable content (HTML from a proxy, truncated JSON, no
    // `content`, an encoding other than base64 - GitHub sends "none" for big
    // files, which the raw rung can still serve) is NOT a missing file.
    return { failure: { status: "200-invalid" } };
  }
  return { failure: gh.kind === "unreadable" ? { status: gh.status } : null };
}

/** One Gluecron contents read, checked against its own size and git blob sha. */
async function readBlobFromGluecron(owner: string, repo: string, filePath: string, ref: string, deps: ReadDeps): Promise<BlobAttempt> {
  const qs = ref ? `?ref=${encodeURIComponent(ref)}&encoding=base64` : `?encoding=base64`;
  const res = await hostRead.readWithRetry(
    () => paced(deps, () => gluecronApi(
      "GET",
      `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${filePath
        .split("/")
        .map(encodeURIComponent)
        .join("/")}${qs}`,
      undefined,
      deps.maxBytes !== undefined ? { maxBytes: deps.maxBytes } : undefined,
    )),
    retryDeps(deps),
  );
  if (res.kind === "ok") {
    const usable = hostRead.usableContent((res.response as GluecronApiResponse).data, true);
    return usable !== null ? { content: usable } : { failure: { status: "200-invalid" } };
  }
  // Gluecron answers 404 alike for a missing path, a directory and an unknown
  // ref, so a 404 on a path its own tree listing named is NOT proof of absence.
  if (res.kind === "absent" && deps.listed) return { failure: { status: "404-listed" } };
  return { failure: res.kind === "unreadable" ? { status: res.status } : null };
}

async function paced<T>(deps: ReadDeps, go: () => Promise<T>): Promise<T> {
  if (deps.pacer) await deps.pacer.acquire();
  return go();
}

/** The anonymous public rungs (archive, then raw.githubusercontent.com): GitHub-hosted reads only. */
async function readBlobAnonymous(owner: string, repo: string, filePath: string, ref: string, isGitHub: boolean, unresolved: () => BlobRead, deps: ReadDeps = {}): Promise<BlobRead> {
  // Every credentialed path failed - serve the blob from the anonymous public
  // archive (memoised per repo, so this is a Map lookup after the first call).
  try {
    const snap = await publicSnapshot(owner, repo, ref || "HEAD");
    const hit = snap.contents.get(filePath);
    return hit ? { state: "ok", content: hit, status: 200 } : unresolved();
  } catch {
    // Archive over the cap (or unreachable): raw.githubusercontent.com serves
    // a public repo's files one at a time, anonymously and outside the REST
    // rate limit - the blob-side twin of anonymousGithubTree(). A private repo
    // or an unreadable file is never reported as a clean one: it is "absent"
    // only when no host refused us, else "unreadable".
    if (!isGitHub) return unresolved();
    try {
      const raw = await fetchWithTimeout(
        `https://raw.githubusercontent.com/${owner}/${repo}/${ref || "HEAD"}/${filePath.split("/").map(encodeURIComponent).join("/")}`,
        { headers: { "User-Agent": "GateTest" } },
      );
      if (raw.ok) {
        if (deps.maxBytes === undefined) return { state: "ok", content: await raw.text(), status: 200 };
        const t = await readCappedText(raw, deps.maxBytes);
        return t === null ? { state: "unreadable", content: "", status: RESPONSE_TOO_LARGE } : { state: "ok", content: t, status: 200 };
      }
      if (raw.status === 404) return unresolved();
      return { state: "unreadable", content: "", status: raw.status };
    } catch {
      return { state: "unreadable", content: "", status: null };
    }
  }
}

export async function readBlob(
  owner: string,
  repo: string,
  filePath: string,
  ref: string,
  token: string,
  deps: ReadDeps = {},
): Promise<BlobRead> {
  // The first refusal we could not get past; set only by an unreadable answer.
  let failure: { status: number | string | null } | null = null;
  const gluecronHosted = onGluecron(deps);
  const isGitHub = onlyGitHub(deps);
  if (isGitHub && token) {
    const a = await readBlobFromGitHub(owner, repo, filePath, ref, token, deps);
    if ("content" in a) return { state: "ok", content: a.content, status: 200 };
    failure = a.failure;
    // A body past the response cap is terminal: no other rung is asked (the anonymous one downloads a whole archive).
    if (failure && failure.status === RESPONSE_TOO_LARGE) return { state: "unreadable", content: "", status: RESPONSE_TOO_LARGE };
  }
  // Gluecron is PAT-only (resolveRepoAuth never selects it without a token),
  // so an unauthenticated round-trip per blob would be 60 wasted requests per
  // scan - skip straight to the public snapshot when there is no token.
  if (!onlyGitHub(deps) && getToken()) {
    const a = await readBlobFromGluecron(owner, repo, filePath, ref, deps);
    if ("content" in a) return { state: "ok", content: a.content, status: 200 };
    failure = failure || a.failure;
    if (failure && failure.status === RESPONSE_TOO_LARGE) return { state: "unreadable", content: "", status: RESPONSE_TOO_LARGE };
  }
  const unresolved = (): BlobRead => (failure
    ? { state: "unreadable", content: "", status: failure.status }
    : { state: "absent", content: "", status: 404 });
  // A Gluecron-hosted repo never asks a GitHub host (see fetchTreeWithMetadata).
  if (gluecronHosted) return unresolved();
  return readBlobAnonymous(owner, repo, filePath, ref, isGitHub, unresolved, deps);
}

/**
 * Fetch a single blob, returning utf-8 decoded content, from the repository's
 * own host (`host` is required and throws without it).
 * Returns "" if the file can't be read (path not found, binary, refused). Callers
 * that must tell "not there" from "could not read" use `readBlob`; the scan's
 * per-file loader (`loadRepoFiles`), the fix route and the workspace hydrator do.
 */
export async function fetchBlob(
  owner: string,
  repo: string,
  filePath: string,
  ref: string,
  token: string,
  host: "gluecron" | "github",
): Promise<string> {
  return (await readBlob(owner, repo, filePath, ref, token, { host: hostOf({ host }, "fetchBlob") })).content;
}

// ── Whole-repo loader ─────────────────────────────────────────────────────
// Every scan path used to read a 50–60 file SAMPLE of a repo through N
// per-blob API calls, so a $399 Forensic scan of a 2,000-file repo analysed
// ~2.5% of it and could report "clean". One archive download hands back the
// entire tree with contents; the per-blob API is now the fallback, not the
// default. Order: credentialed archive (private repos too) → anonymous
// archive (public repos, dead credential) → tree + capped blob reads.

interface RepoFilesResult {
  /** every path in the tree (including binaries and files not loaded) */
  paths: string[];
  /** text files actually loaded, after `filter`, up to `maxFiles` */
  fileContents: Array<{ path: string; content: string }>;
  source: "archive" | "archive-anonymous" | "gluecron-archive" | "api" | "gitlab-archive";
  truncated: boolean; /** what cut the read (coverage-reason.js names it); null when nothing did */ truncatedBy?: "stream-end" | "file-cap" | "bytes" | "archive-files" | "per-file-reads" | "host-tree" | null;
  /** true when an archive stream stopped at an entry boundary with no end-of-archive zero blocks */
  endMissing?: boolean;
  warning: string | null;
  /** per-file read tally on the "api" source; null when an archive supplied every file at once */
  readCoverage?: ReadCoverage | null;
  /** why the host archive was not used (Gluecron-hosted loads that fell back to per-file reads); null when it was used or never tried. Reaches the verdict text (gate-verdict.js). */
  archiveFallback?: { reason: string; status: number | null; elapsedMs: number } | null;
  /**
   * With `withDigests` on an archive read: sha256 of EVERY filtered text file the archive carried (empty ones
   * included), past `maxFiles` too (whose contents this result does not hand over). Two reads' digests give the
   * complete changed set of the readable files up to the archive reader's caps; binary files and files over
   * the per-file byte cap carry no digest. Absent on the per-file "api" source.
   */
  digests?: Map<string, string>;
  /** false when the archive reader itself dropped text files (its own cap): the digests are then a subset and prove nothing about the rest */
  digestsComplete?: boolean;
  /** bytes of each oversize text file that carries a digest but no content (the executor's bounded changed-file read plans from it) */
  oversizeSizes?: Map<string, number>;
  /** the retained text of one path of this read, including past `maxFiles`; undefined when it was not kept */
  contentOf?: (path: string) => string | undefined;
  /** Merjax archive: removes the on-disk copy of the text (`fileContents` entries read from it lazily, so they must not be read after). The run that ends with the files calls it (scan-engine-dispatch.ts releases them); absent when the text is in memory. */
  dispose?: () => void;
  /**
   * Listed paths (after `filter`) this read never read: `binary` and `oversize` where the archive reader recorded the
   * reason, `unspecified` for a path with no text and no recorded reason on a snapshot whose reader dropped nothing for
   * its own cap (so it was binary or over the per-file limit). Absent on the per-file "api" source (readCoverage covers it).
   */
  unreadFiles?: UnreadFiles; unreadWhy?: UnreadWhy; // unreadWhy: the reader's per-path facts, for unread-lockfiles.js
}

export type UnreadFiles = { binary: number; oversize: number; unspecified: number }; export type UnreadWhy = { skipped?: Map<string, string>; sizes?: Map<string, number>; empty?: Set<string>; filter?: (p: string) => boolean };

interface LoadRepoFilesOptions {
  /** cap on loaded text files (default 4000 — the engine, not the wire, is the limit now) */
  maxFiles?: number;
  /** cap on per-blob API reads when the archive path is unavailable (default 200) */
  maxBlobReads?: number;
  /** keep only these paths (default: everything except node_modules/.next/dist/vendor/lockfiles) */
  filter?: (path: string) => boolean;
  /** paths to load first when a cap applies (workspace manifests, files being fixed…) */
  prioritize?: (path: string) => boolean;
  /** wall-clock deadline (Date.now()-relative) — API blob reads stop when reached */
  deadlineMs?: number;
  /** archive reads also return a content digest for every filtered text file, past `maxFiles` too (the change-set read, scan-executor.ts) */
  withDigests?: boolean;
  /** Merjax archive only: read just these paths (a targeted re-read of changed files the first read's retention budget dropped); the result's fileContents holds them and nothing else */
  onlyPaths?: ReadonlySet<string>;
  /** the repository's host, stated by the caller (required; a call inside withoutServerCredential is also stated by that scope): "gluecron" = never any GitHub host, "github" = never the Gluecron host */
  host: "gluecron" | "github";
  /**
   * Merjax only: the caller has just proved the repository public (gatePublicMerjaxRepo), so the archive is
   * read with NO credential and a refusal ends the read as a typed outcome (busy, or no archive) instead of
   * falling to the per-file API path, which an anonymous reader can never use.
   */
  anonymousPublic?: boolean;
  /** the branch the queued commit came from (`refs/heads/<name>`): read when the sha itself is refused, only if it still is that head */
  branchRef?: string;
  /** test seam: injected sleep / clock / policy for the retry and pacing (host-read.js) */
  readDeps?: ReadDeps;
}

const DEFAULT_EXCLUDED_SEGMENTS = ["node_modules/", ".next/", "dist/", "vendor/", ".git/"];
// Lockfiles are NOT excluded (only the binary bun.lockb is): the cveFeed module reads them from the
// loaded tree, and dropping them here made it report "no readable lockfile" for a repo that tracks one
// (Nyilo PR 10097, package-lock.json 323,869 bytes). One list of the names it reads: lockfile-coverage.js.
const DEFAULT_EXCLUDED_FILES = /(^|\/)bun\.lockb$|\.min\.(js|css)$|\.map$/;

function defaultRepoFileFilter(p: string): boolean {
  if (DEFAULT_EXCLUDED_SEGMENTS.some((seg) => p === seg.slice(0, -1) || p.startsWith(seg) || p.includes(`/${seg}`))) return false;
  if (DEFAULT_EXCLUDED_FILES.test(p)) return false;
  return true;
}

// Cross-request archive cache. Decision (SEC-CACHE): kept, because it is a pure
// performance cache of host data (a miss only costs a repeat download; no answer
// depends on it), and made safe:
//   - a result read WITH a credential is only ever served to that exact credential:
//     the key carries an HMAC of the token under a per-process random key, so the
//     token itself is never stored, logged or recoverable from a key, and the box's
//     server token, a customer's one-shot token and anonymous reads never share a slot;
//   - bounded in entries (SNAPSHOT_MEMO_MAX) AND in resolved bytes (ARCHIVE_MEMO_MAX_BYTES),
//     oldest evicted first; expiry is enforced on read and expired entries are purged on write;
//   - failures are never cached.
const ARCHIVE_MEMO_MAX_BYTES = 32 * 1024 * 1024;
const archiveKeyHmacKey = crypto.randomBytes(32);
const archiveMemo = new Map<string, { expires: number; bytes: number; promise: Promise<Snapshot> }>();

function credentialSlot(token: string): string {
  return token ? `cred:${crypto.createHmac("sha256", archiveKeyHmacKey).update(token).digest("hex")}` : "anon";
}

function snapshotBytes(snap: Snapshot): number {
  let n = 0;
  for (const p of snap.paths) n += p.length;
  // A spooled snapshot's text is on disk: its size is metadata, and counting it never reads it back.
  const spool = (snap as unknown as { spool?: { totalBytes: () => number } }).spool;
  if (spool) return n + spool.totalBytes();
  for (const [k, v] of snap.contents) n += k.length + v.length;
  return n;
}

/** Drop a memo entry; the spool it holds (its master copy) goes with it. Readers hold clones (leaseOf), so none is cut off. */
function dropArchiveEntry(key: string, entry: { promise: Promise<Snapshot> }): void {
  archiveMemo.delete(key);
  entry.promise.then((snap) => { const d = (snap as unknown as SpooledSnapshot).dispose; if (d) d(); }, () => {});
}

/** The memoised snapshot as one reader's own: its spool is a clone, so that reader's release (releaseSpoolsOf) touches nobody else's. */
function leaseOf(snap: Snapshot): Snapshot {
  const s = snap as unknown as { spool?: { clone: () => { contents: () => unknown; dispose: () => void } } };
  if (!s.spool) return snap;
  const copy = s.spool.clone();
  return Object.assign(Object.create(snap), { contents: copy.contents(), spool: copy, dispose: () => copy.dispose() });
}

function pruneArchiveMemo(now: number, incomingEntries: number): void {
  for (const [k, v] of archiveMemo) if (v.expires <= now) dropArchiveEntry(k, v);
  const byAge = () => [...archiveMemo.entries()].sort((a, b) => a[1].expires - b[1].expires)[0];
  const bytes = () => [...archiveMemo.values()].reduce((a, v) => a + v.bytes, 0);
  while (archiveMemo.size > 0 && (archiveMemo.size + incomingEntries > SNAPSHOT_MEMO_MAX || bytes() > ARCHIVE_MEMO_MAX_BYTES)) {
    const oldest = byAge();
    if (!oldest) break;
    dropArchiveEntry(oldest[0], oldest[1]);
  }
}

function archiveSnapshot(owner: string, repo: string, ref: string, token: string, maxFiles: number): Promise<Snapshot> {
  const key = `${owner}/${repo}@${ref}#${credentialSlot(token)}#${maxFiles}`;
  const now = Date.now();
  const hit = archiveMemo.get(key);
  if (hit && hit.expires > now) return hit.promise.then(leaseOf);
  if (hit) dropArchiveEntry(key, hit);
  pruneArchiveMemo(now, 1);
  const promise = repoSnapshot.fetchPublicRepoSnapshot(owner, repo, ref, { token, maxFiles });
  const entry = { expires: now + SNAPSHOT_TTL_MS, bytes: 0, promise };
  archiveMemo.set(key, entry);
  promise.then(
    (snap) => {
      if (archiveMemo.get(key) !== entry) return;
      entry.bytes = snapshotBytes(snap);
      pruneArchiveMemo(Date.now(), 0);
    },
    () => { if (archiveMemo.get(key) === entry) archiveMemo.delete(key); },
  );
  return promise.then(leaseOf);
}

function orderForLoad(paths: string[], filter: (p: string) => boolean, prioritize?: (p: string) => boolean): string[] {
  const kept = paths.filter(filter);
  if (!prioritize) return kept;
  const first: string[] = [];
  const rest: string[] = [];
  for (const p of kept) (prioritize(p) ? first : rest).push(p);
  return [...first, ...rest];
}

/** One structured line per failed host read: owner/repo, ref kind and each step's status. Never a credential. */
function logHostRead(owner: string, repo: string, ref: string, f: { tree: number; metadata?: number; branch?: number; kind: string }): void {
  // eslint-disable-next-line no-console
  console.error(
    `[git-host-read] ${owner}/${repo} refKind=${refKindOf(ref)} tree=${f.tree} metadata=${f.metadata ?? "not-probed"} branch=${f.branch ?? "not-tried"} kind=${f.kind}`,
  );
}

/**
 * `refs/heads/<name>` to `<name>` when it is a plain branch name, else "" (it is sent to the host).
 * Refused: a leading `-` in any segment (a name that reads as an option), `.`/`..`/empty segments,
 * and anything over 255 characters.
 */
function branchNameOf(branchRef: string | undefined): string {
  const m = /^refs\/heads\/([A-Za-z0-9._\/-]+)$/.exec(branchRef || "");
  if (!m || m[1].length > 255) return "";
  return m[1].split("/").some((seg) => seg === ".." || seg === "." || seg === "" || seg.startsWith("-")) ? "" : m[1];
}

/**
 * The git host answered 404 for the tree at `ref`. It answers 404 for a private
 * repository the credential cannot see too, so 404 alone proves nothing. Failure
 * path only: (1) a queued commit sha refused while its branch still points at
 * that very commit is read through the branch name; a branch that has moved is
 * refused, never scanned as a different commit; (2) otherwise one metadata
 * probe: readable metadata means the repository is there and the tree at the
 * ref is what was refused.
 */
async function recoverHostNotFound(owner: string, repo: string, ref: string, branchRef: string | undefined): Promise<FetchTreeResult> {
  const base = `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const branch = refKindOf(ref) === "commit_sha" ? branchNameOf(branchRef) : "";
  let branchStatus: number | undefined;
  if (branch) {
    try {
      const head = await readBranchHeadCommit(owner, repo, branch);
      if ("sha" in head) {
        if (head.sha !== ref.toLowerCase()) {
          logHostRead(owner, repo, ref, { tree: 404, branch: 200, kind: "ref_moved" });
          throw new GitHostReadError("ref_moved", owner, repo, ref, 404, branch);
        }
        const res = await gluecronApi("GET", `${base}/tree/${encodeURIComponent(branch)}?recursive=1`);
        branchStatus = res.status;
        if (res.status === 200 && (res.data as GluecronTreeResponse).tree) {
          logHostRead(owner, repo, ref, { tree: 404, branch: 200, kind: "recovered_by_branch" });
          return hostRead.treeResultOf(owner, repo, ref, res.data as GluecronTreeResponse & { truncated?: boolean });
        }
      } else {
        branchStatus = head.status;
      }
    } catch (err) {
      if (isGitHostReadError(err)) throw err;
      branchStatus = 0; // the fallback itself failed: report the original refusal below
    }
  }
  let metaStatus = 0;
  try {
    metaStatus = (await gluecronApi("GET", base)).status;
  } catch (err) {
    const why = err instanceof Error ? err.message : "network error";
    logHostRead(owner, repo, ref, { tree: 404, metadata: 0, branch: branchStatus, kind: "unreachable" });
    throw new GitHostReadError("unreachable", owner, repo, ref, 0, /timeout|timed out|abort/i.test(why) ? "timed out" : why);
  }
  if (metaStatus >= 200 && metaStatus < 300) {
    logHostRead(owner, repo, ref, { tree: 404, metadata: metaStatus, branch: branchStatus, kind: "tree_refused" });
    throw new GitHostReadError("tree_refused", owner, repo, ref, 404);
  }
  const o = outcomeOfStatus(metaStatus);
  logHostRead(owner, repo, ref, { tree: 404, metadata: metaStatus, branch: branchStatus, kind: o.kind });
  if (o.kind === "not_found") throw new RepoNotFoundError(owner, repo, ref);
  throw new GitHostReadError(o.kind as GitHostReadKind, owner, repo, ref, metaStatus);
}

/**
 * The per-file read pass: bounded concurrency, paced, under the scan deadline.
 * Returns the files read and the tally of those that were not (unread, never absent).
 */
async function readFilesPass(
  owner: string,
  repo: string,
  ref: string,
  readToken: string,
  toRead: string[],
  readDeps: ReadDeps,
  deadlineMs: number | undefined,
): Promise<{ fileContents: Array<{ path: string; content: string }>; readCoverage: ReadCoverage }> {
  const fileContents: Array<{ path: string; content: string }> = [];
  const coverage = hostRead.makeCoverage();
  const concurrency = readDeps.policy?.concurrency ?? hostRead.READ_POLICY.concurrency;
  let cursor = 0;
  let started = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    for (;;) {
      if (deadlineMs && Date.now() > deadlineMs) return;
      const i = cursor++;
      if (i >= toRead.length) return;
      const p = toRead[i];
      started++;
      coverage.attempt();
      try {
        const read = await readBlob(owner, repo, p, ref, readToken, { ...readDeps, listed: true });
        if (read.state === "ok" && read.content) fileContents.push({ path: p, content: read.content });
        else if (read.state === "unreadable") coverage.fail(p, read.status);
      } catch {
        coverage.fail(p, null); // error-ok — counted as unread, never as a missing file
      }
    }
  });
  await Promise.all(workers);
  // Files the wall-clock deadline stopped us before we asked for: unread too.
  coverage.skipped(toRead.length - started);
  const readCoverage = coverage.result();
  return { fileContents, readCoverage };
}

/** A snapshot (any archive) as the loader's result: filtered, ordered, capped at `maxFiles`. */
export function resultFromSnapshot(
  snap: Snapshot,
  source: RepoFilesResult["source"],
  filter: (p: string) => boolean,
  prioritize: LoadRepoFilesOptions["prioritize"],
  maxFiles: number,
  withDigests = false,
): RepoFilesResult {
  const ordered = orderForLoad(snap.paths, filter, prioritize);
  const fileContents: Array<{ path: string; content: string }> = [];
  const digests = withDigests ? new Map<string, string>() : undefined;
  // A streaming reader digests every text file whether or not it kept the text: its digests are complete even
  // when its retention budget (file count, retained bytes) dropped files, so a budget never hides a change.
  const streamed = (snap as { digests?: Map<string, string> }).digests;
  let loadable = 0;
  const reasons = (snap as { skipped?: Map<string, string> }).skipped;
  const oversizeDigests = (snap as { oversizeDigests?: Map<string, string> }).oversizeDigests;
  const oversizeSizes = (snap as { oversizeSizes?: Map<string, number> }).oversizeSizes;
  const sizes = new Map<string, number>(), empty = new Set<string>();
  const unreadFiles: UnreadFiles = { binary: 0, oversize: 0, unspecified: 0 };
  const spooled = (snap as unknown as SpooledSnapshot).spool ? (snap as unknown as SpooledSnapshot) : null;
  const sizeOf = spooled ? spooled.contents.sizeOf : undefined;
  for (const p of ordered) {
    // Spooled: the byte count says whether the file exists and is empty without reading it; its text is read only when asked for.
    const c = spooled && sizeOf ? (sizeOf.call(spooled.contents, p) === undefined ? undefined : "spooled") : snap.contents.get(p);
    if (c === undefined) {
      const why = reasons ? reasons.get(p) : undefined;
      if (why === "binary") unreadFiles.binary++;
      else if (why === "oversize") {
        unreadFiles.oversize++;
        // Digested but never loaded: a changed file over the per-file limit is changed AND unread
        // (the executor reads a digest with no content as `unreadableChanged`), never absent.
        const od = oversizeDigests && oversizeDigests.get(p);
        if (digests && od) {
          digests.set(p, od);
          const sz = oversizeSizes && oversizeSizes.get(p);
          if (typeof sz === "number") sizes.set(p, sz);
        }
      }
      // A path the archive reader dropped for its own file/byte cap is disclosed by `truncated`, not here.
      else if (!snap.truncated && !reasons) unreadFiles.unspecified++;
      continue;
    }
    // An empty file is digested (a file emptied by the change is a change) but not loaded, as before.
    if (digests && !streamed) digests.set(p, crypto.createHash("sha256").update(c).digest("hex"));
    if (spooled && sizeOf) {
      if (!sizeOf.call(spooled.contents, p)) { empty.add(p); continue; }
      loadable++;
      if (fileContents.length < maxFiles) fileContents.push(snapshotSpool.lazyFile(p, spooled.spool));
      continue;
    }
    if (!c) { empty.add(p); continue; }
    loadable++;
    if (fileContents.length < maxFiles) fileContents.push({ path: p, content: c });
  }
  const endMissing = Boolean((snap as { endMissing?: boolean }).endMissing);
  const truncated = snap.truncated || endMissing || loadable > fileContents.length; const overCap = loadable > fileContents.length ? "file-cap" : (snap as { truncatedBy?: string | null }).truncatedBy === "bytes" ? "bytes" : "archive-files";
  const warning = endMissing
    ? (snap.warning || "Archive stream ended without an end-of-archive marker — trailing files may be missing; not a complete read.")
    : (truncated
      ? `Repository has more text files than the ${maxFiles}-file scan cap — analysed the first ${fileContents.length}; findings in the remainder are not reported.`
      : snap.warning);
  const base: RepoFilesResult = { paths: snap.paths, fileContents, source, truncated, truncatedBy: !truncated ? null : endMissing ? "stream-end" : overCap, warning, unreadFiles, unreadWhy: { skipped: reasons, sizes: oversizeSizes, empty, filter }, ...(endMissing ? { endMissing: true } : {}), ...(spooled && spooled.dispose ? { dispose: spooled.dispose } : {}) };
  if (!digests) return base;
  if (streamed) for (const p of ordered) { const d = streamed.get(p); if (d !== undefined) digests.set(p, d); }
  return { ...base, digests, digestsComplete: repoSnapshot.snapshotDigestsComplete(snap as { truncated: boolean; endMissing?: boolean }, !!streamed), contentOf: (p) => snap.contents.get(p), oversizeSizes: sizes };
}

/**
 * Load a repository's file tree AND text contents in as few requests as
 * possible. Never throws for "we could read the tree but a blob failed";
 * throws only when the tree itself is unreadable (same contract as
 * fetchTree, so callers keep their existing error handling).
 */
export async function loadRepoFiles(
  owner: string,
  repo: string,
  ref: string,
  token: string,
  opts: LoadRepoFilesOptions,
): Promise<RepoFilesResult> {
  const host = hostOf({ host: opts && opts.host }, "loadRepoFiles");
  const {
    maxFiles = 4000,
    maxBlobReads = 200,
    filter = defaultRepoFileFilter,
    prioritize,
    deadlineMs,
    withDigests = false,
  } = opts;
  const failures: string[] = [];
  let archiveFallback: RepoFilesResult["archiveFallback"] = null;

  // 0: a Gluecron-hosted repository is read through the host's own archive
  // endpoint (/{owner}/{repo}/archive/{ref}.tar.gz): one request for the whole
  // tree instead of one per file, which is what exhausted the host's per-address
  // rate bucket. If it cannot be read, the per-file path below runs unchanged.
  const readDeps = { ...hostRead.makeReadDeps(opts.readDeps, host, deadlineMs), host };
  const gluecronHosted = onGluecron(readDeps);
  // Only with a Gluecron credential in hand: a load that holds none (a paid
  // session that must not use the server's token) never asks the host at all.
  const anonymousPublic = gluecronHosted && opts.anonymousPublic === true && !hostCredential.isGluecronToken(token);  // retired-ok: compatibility identifier
  if (gluecronHosted && (anonymousPublic || hostCredential.isGluecronToken(token))) {  // retired-ok: compatibility identifier
    const archiveStart = Date.now();
    try {
      const snap = await repoSnapshot.fetchGluecronArchiveSnapshot(owner, repo, ref || "HEAD", {
        baseUrl: getBaseUrl(), token: anonymousPublic ? "" : token, retry: retryDeps(readDeps), maxFiles: Math.max(maxFiles * 3, maxFiles + 2000),
        ...(opts.onlyPaths ? { onlyPaths: opts.onlyPaths } : {}),
      });
      return resultFromSnapshot(snap, "gluecron-archive", filter, prioritize, maxFiles, withDigests);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      failures.push(reason);
      const status = archiveStatus(err) || null;
      if (anonymousPublic) {
        // Public, proven so: there is no other rung an anonymous reader can use. 429/503 is the host's limit
        // (after the bounded retries), 404 means the host has no archive for a repository it called public.
        if (status === 429 || status === 503) throw new GitHostReadError("host_busy", owner, repo, ref, status);
        if (status === 404) throw new GitHostReadError("archive_missing", owner, repo, ref, status);
        throw new GitHostReadError("host_error", owner, repo, ref, status ?? 0, reason.slice(0, 120));
      }
      archiveFallback = { reason, status, elapsedMs: Date.now() - archiveStart };
      // eslint-disable-next-line no-console
      console.error(`[git-host-archive] ${owner}/${repo} fallback status=${status ?? "none"} elapsedMs=${archiveFallback.elapsedMs} reason=${JSON.stringify(reason.slice(0, 300))}`);
    }
  }

  // 1 + 2: archive (credentialed, then anonymous). GitHub-hosted only: the
  // codeload archive below is GitHub's and is never asked about a Gluecron repo.
  //
  // GT-F.67: a 404 from the ANONYMOUS archive is final for GitHub: the repo
  // does not exist, or it is private and no credential we hold can see it. It
  // never triggers a retry with the box-wide GITHUB_TOKEN / GATETEST_GITHUB_TOKEN
  // (dead on the box, KI 112): that retry could only turn "not found" into
  // "our credential was rejected". The box-wide token is therefore tried
  // AFTER the anonymous archive and only when that failed for another reason
  // (over the size cap, upstream outage). A caller-supplied token (a GitHub
  // App installation token, plausibly valid, and the only way a private repo
  // is readable) keeps the credentialed-first order, and if that token is
  // actively refused (401/403) the failure stays an honest auth error.
  //
  // The credential is bound to its host: `token` may be Gluecron's (resolveRepoAuth
  // returns it when Gluecron answers the repo ping), and the GitHub archive must
  // never see it. `archiveToken` is "" for any non-GitHub credential, so such a
  // load makes one anonymous archive attempt and then reads the repo from
  // Gluecron below, with Gluecron's own credential.
  const archiveToken = hostCredential.githubCredential(token);
  const anonAttempt = { tok: "", source: "archive-anonymous" as RepoFilesResult["source"] };
  const authAttempt = { tok: archiveToken, source: "archive" as RepoFilesResult["source"] };
  const boxWide = archiveToken !== "" && archiveToken === getGithubToken();
  // A Gluecron-hosted repo (explicit host) makes no GitHub request at all: no archive attempt,
  // no snapshot rung, no raw fetch.
  const attempts = gluecronHosted ? [] : boxWide ? [anonAttempt, authAttempt] : archiveToken ? [authAttempt, anonAttempt] : [anonAttempt];
  let publicArchive404 = false;
  let credentialRefused = false;
  // A credentialed archive that failed for a reason other than a 404 (a 415, a 5xx): the anonymous 404 below
  // proves only that a stranger cannot see the repository, never that it does not exist (2026-11-24: the
  // installation token's 415 plus the anonymous 404 read "repository or ref not found" for a private repo).
  let credentialedFailedUnproven = false;
  for (const attempt of attempts) {
    if (boxWide && attempt.tok && publicArchive404) break; // never send the box-wide token after a public 404
    try {
      // maxFiles caps TEXT files kept by the archive reader; ask for headroom
      // so a filter that drops vendor dirs still leaves `maxFiles` to load.
      const snap = await archiveSnapshot(owner, repo, ref || "HEAD", attempt.tok, Math.max(maxFiles * 3, maxFiles + 2000));
      return resultFromSnapshot(snap, attempt.source, filter, prioritize, maxFiles, withDigests);
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err));
      const status = archiveStatus(err);
      if (!attempt.tok && status === 404) publicArchive404 = true;
      if (attempt.tok && (status === 401 || status === 403)) credentialRefused = true;
      else if (attempt.tok && status !== 404 && !boxWide) credentialedFailedUnproven = true;
    }
  }

  // The public archive said 404 and no credential of ours was refused. Nothing
  // on GitHub can answer differently, but Gluecron may hold a repo GitHub does
  // not: if it is configured, ask it (with no GitHub credential). Otherwise,
  // or if it cannot see the repo either, the answer is "not found".
  const publicNotFound = publicArchive404 && !credentialRefused && !credentialedFailedUnproven;
  if (publicNotFound) throw new RepoNotFoundError(owner, repo, ref);

  // 3: tree + capped blob reads (the historical path).
  let tree: FetchTreeResult;
  const readToken = publicNotFound ? "" : token; // no GitHub credential once GitHub said not found
  try {
    tree = await fetchTreeWithMetadata(owner, repo, ref || "HEAD", readToken, readDeps);
  } catch (err) {
    // A typed host failure (incl. 429/5xx after the retries) is never "repository not found".
    if (isGitHostReadError(err)) {
      logHostRead(owner, repo, ref, { tree: err.httpStatus, kind: err.kind });
      throw err;
    }
    const hostNotFound = (err as { hostNotFound?: boolean } | null)?.hostNotFound === true;
    if (hostNotFound) tree = await recoverHostNotFound(owner, repo, ref, opts.branchRef);
    else if (publicNotFound) throw new RepoNotFoundError(owner, repo, ref);
    else throw err;
  }
  const ordered = orderForLoad(tree.paths, filter, prioritize);
  const toRead = ordered.slice(0, Math.min(maxBlobReads, maxFiles));
  const { fileContents, readCoverage } = await readFilesPass(owner, repo, ref || "HEAD", readToken, toRead, readDeps, deadlineMs);
  const truncated = tree.truncated || ordered.length > toRead.length;
  let warning = truncated
    ? `Archive read unavailable (${failures.join("; ") || "no archive attempt"}) — fell back to per-file reads capped at ${toRead.length} of ${ordered.length} files; findings in the remainder are not reported.${tree.truncated && tree.warning ? ` ${tree.warning}` : ""}`
    : tree.warning;
  if (!truncated && gluecronHosted && failures.length > 0) {
    const archiveNote = `Archive read unavailable (${failures.join("; ")}) — read per file instead.`;
    warning = warning ? `${archiveNote} ${warning}` : archiveNote;
  }
  if (readCoverage.unread > 0) {
    const codes = Object.entries(readCoverage.statuses).map(([k, n]) => `${k} x${n}`).join(", ");
    const unreadNote = `${readCoverage.unread} of ${readCoverage.intended} files could not be read from the git host (${codes}) — not checked, this is not a full scan.`;
    warning = warning ? `${warning} ${unreadNote}` : unreadNote;
  }
  return { paths: tree.paths, fileContents, source: "api", truncated, truncatedBy: !truncated ? null : tree.truncated ? "host-tree" : "per-file-reads", warning, readCoverage, archiveFallback, unreadWhy: { filter } };
}

// ── gitlab.com support (board item, PR #599 follow-up) ────────────────────
// isGitRepoUrl (scan-worker.js) has recognised gitlab.com URLs since #599;
// nothing downstream fetched them, so every such scan retried and dead-
// lettered. PUBLIC projects only, unauthenticated (Boss Rule #2 — no new
// dependency, no credential to manage). Self-hosted GitLab is out of scope:
// the caller (scan-executor.ts) only reaches here after matching the
// hostname against exactly "gitlab.com".

const GITLAB_BASE_URL = "https://gitlab.com";

/**
 * Resolve a PUBLIC gitlab.com project's default branch. GitLab's archive
 * endpoint (unlike GitHub's codeload, which accepts the literal ref "HEAD")
 * has no such alias, so a caller with no specific ref must be told the real
 * default branch first. One extra unauthenticated call per scan (not memoised
 * — this runs once per scan, not once per file like fetchBlob). Bounded by
 * `fetchWithTimeout` (60s) like every other host API call in this file —
 * never a bare `fetch`.
 *
 * Throws with `.httpStatus` set to the response status so the caller can
 * tell "the host said no" (401/403/404) apart from a network failure.
 */
async function resolveGitlabDefaultBranch(projectPath: string): Promise<string> {
  const res = await fetchWithTimeout(
    `${GITLAB_BASE_URL}/api/v4/projects/${encodeURIComponent(projectPath)}`,
    { headers: { "User-Agent": "GateTest", Accept: "application/json" } },
  );
  if (!res.ok) {
    const err = new Error(`gitlab project lookup for ${projectPath} returned HTTP ${res.status}`) as Error & { httpStatus?: number };
    err.httpStatus = res.status;
    throw err;
  }
  const data = (await res.json()) as { default_branch?: string };
  return typeof data.default_branch === "string" && data.default_branch ? data.default_branch : "main";
}

/**
 * Load a PUBLIC gitlab.com project's files. Archive-only, unauthenticated —
 * there is no credentialed path to fall back to here (gitlab.com support is
 * public-repos-only by design), so unlike `loadRepoFiles` there is no
 * "tree + capped blob reads" third attempt.
 *
 * `projectPath` is the FULL path including subgroups
 * ("group/subgroup/project") — GitLab's API takes that as one URL-encoded
 * segment, unlike GitHub's owner/repo split, which is why this is a sibling
 * function rather than a branch inside `loadRepoFiles`.
 *
 * A read failure (private project, 404, self-hosted instance, network
 * error) propagates with `.httpStatus` set when the failure was an HTTP
 * status code (401/403/404) — the caller (scan-executor.ts) reports that as
 * `gitlab:not-accessible`, never retried; no `.httpStatus` (network error,
 * decompression failure, cap exceeded) falls through to the normal
 * retry/dead-letter classification in scan-queue-store.js, same as any
 * other host.
 */
export async function loadGitlabRepoFiles(
  projectPath: string,
  ref: string,
  opts: Omit<LoadRepoFilesOptions, "host"> = {},
): Promise<RepoFilesResult> {
  const { maxFiles = 4000, filter = defaultRepoFileFilter, prioritize } = opts;

  const resolvedRef = ref && ref.toUpperCase() !== "HEAD"
    ? ref
    : await resolveGitlabDefaultBranch(projectPath);

  const snap = await repoSnapshot.fetchPublicGitlabSnapshot(projectPath, resolvedRef, {
    // maxFiles caps TEXT files kept by the archive reader; ask for headroom
    // so a filter that drops vendor dirs still leaves `maxFiles` to load.
    maxFiles: Math.max(maxFiles * 3, maxFiles + 2000),
  });
  // The one converter (spooled text is read lazily and released by the run that uses it, as for every other host).
  return resultFromSnapshot(snap, "gitlab-archive", filter, prioritize, maxFiles);
}

/** "GitHub rate-limited or forbade the request (403)" — one status → one
 *  sentence, so a caller can tell an outage from a typo'd repo (N1/F2:
 *  before this every failure here collapsed to a bare null with no reason). */
function describeHttpFailure(host: string, status: number): string {
  if (status === 401) return `${host} rejected the credential (401)`;
  if (status === 403) return `${host} rate-limited or forbade the request (403)`;
  if (status === 404) return `${host} could not find the repository (404)`;
  return `${host} returned HTTP ${status}`;
}

function describeThrown(host: string, err: unknown): string {
  if (err instanceof Error && err.name === "AbortError") return `${host} request timed out`;
  return `${host} request failed (${err instanceof Error ? err.message : "network error"})`;
}

// Reason for a GitHub failure seen on a request that carried NO credential —
// either the caller never had one, or a credentialed attempt already got
// 401/403 and this is the anonymous retry. Deliberately never blames "our
// credential": there wasn't one on this specific request, so a 404 here is
// honestly ambiguous (private repo vs. one that doesn't exist), not a sign
// our token is broken (issue #651: a public repo was showing a credential
// failure to the customer even though it needs no credential at all).
function describeAnonymousGithubFailure(status: number): string {
  if (status === 404)
    return "GitHub could not find this repository without a credential — it is private, was renamed, or does not exist";
  if (status === 403) return "GitHub rate-limited or forbade the anonymous request (403)";
  if (status === 401) return "GitHub requires a credential to view this repository (private or access-restricted)";
  return `GitHub returned HTTP ${status} for an anonymous request`;
}

type GithubRepoRefResult =
  | { ok: true; sha: string; defaultBranch: string }
  | { ok: false; status: number; stage: "repo" | "ref" | "no-sha" };

/** One repo-then-ref lookup with a given header set (bearer or anonymous). */
async function fetchGithubRepoAndRefSha(
  owner: string,
  repo: string,
  branch: string,
  headers: Record<string, string>,
): Promise<GithubRepoRefResult> {
  const ghRepo = await fetchWithTimeout(`https://api.github.com/repos/${owner}/${repo}`, { headers });
  if (!ghRepo.ok) return { ok: false, status: ghRepo.status, stage: "repo" };
  const repoData = (await ghRepo.json()) as { default_branch?: string };
  const defaultBranch = branch || repoData.default_branch || "main";
  const ghRef = await fetchWithTimeout(
    `https://api.github.com/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(defaultBranch)}`,
    { headers },
  );
  if (!ghRef.ok) return { ok: false, status: ghRef.status, stage: "ref" };
  const refData = (await ghRef.json()) as { object?: { sha?: string } };
  if (refData.object?.sha) return { ok: true, sha: refData.object.sha, defaultBranch };
  return { ok: false, status: ghRef.status, stage: "no-sha" };
}

/**
 * Bearer attempt, with an anonymous retry on 401/403 (issue #651: a public
 * repo needs no credential at all, and a stale host token must not make a
 * public repo look broken). Returns a resolved sha, or a customer-safe
 * failure reason — by the time a failure is reported, the anonymous
 * request (no credential at all) is the one that actually failed, so the
 * reason never blames "our credential".
 */
async function attemptGithubBaseBranchSha(
  owner: string,
  repo: string,
  branch: string,
  token: string,
  logTag: string,
): Promise<{ sha: string; defaultBranch: string } | { reason: string }> {
  const bearerHeaders: Record<string, string> = { "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json" };
  Object.assign(bearerHeaders, githubAuth(token));

  const bearer = await fetchGithubRepoAndRefSha(owner, repo, branch, bearerHeaders);
  if (bearer.ok) return { sha: bearer.sha, defaultBranch: bearer.defaultBranch };

  if (!token) return { reason: describeAnonymousGithubFailure(bearer.status) };
  if (bearer.status !== 401 && bearer.status !== 403) {
    return {
      reason:
        bearer.stage === "no-sha"
          ? "GitHub returned the branch ref with no sha"
          : describeHttpFailure("GitHub", bearer.status),
    };
  }

  // Bearer call was 401/403 — retry the same calls with no Authorization
  // header. A public repo resolves here even though our credential is bad.
  const anonHeaders: Record<string, string> = { "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json" };
  const anon = await fetchGithubRepoAndRefSha(owner, repo, branch, anonHeaders);
  if (anon.ok) {
    if (bearer.status === 401) {
      // Server-side only — the customer's repo just resolved fine via the
      // anonymous retry, so this is purely "our box's GITHUB_TOKEN /
      // GATETEST_GITHUB_TOKEN needs rotation," never the customer's problem.
      // eslint-disable-next-line no-console
      console.warn(
        `[resolveBaseBranchSha:${logTag}] host GitHub credential rejected (401) for ${owner}/${repo} — GITHUB_TOKEN/GATETEST_GITHUB_TOKEN needs rotation; anonymous retry resolved the sha`,
      );
    }
    return { sha: anon.sha, defaultBranch: anon.defaultBranch };
  }
  if (anon.stage === "no-sha") return { reason: "GitHub returned the branch ref with no sha" };
  return { reason: describeAnonymousGithubFailure(anon.status) };
}

/**
 * Resolve the tip SHA of a branch. Tries Gluecron's tree endpoint first
 * (which carries the branch-tip sha on the response per its wire contract),
 * then falls back to GitHub's git-ref endpoint. Returns null if neither
 * host can resolve it — plus `reason`, the most recent attempt's own
 * explanation, so the caller can print "sha not resolved: <reason>" instead
 * of a silent null (N1/F2, 2026-09-22: three consecutive customer scans of a
 * public repo all resolved to null with no way to tell why).
 */
export async function resolveBaseBranchSha(
  owner: string,
  repo: string,
  branch: string,
  token: string
): Promise<{ sha: string | null; defaultBranch: string; source: "gluecron" | "github" | "none"; reason?: string }> {
  const attempts: string[] = [];

  // GitHub-first if the token is a GitHub credential
  if (isGitHubToken(token)) {
    try {
      const result = await attemptGithubBaseBranchSha(owner, repo, branch, token, "github-first");
      if ("sha" in result) {
        return { sha: result.sha, defaultBranch: result.defaultBranch, source: "github" };
      }
      attempts.push(result.reason);
    } catch (err) {
      attempts.push(describeThrown("GitHub", err));
    }
  }

  // Try Gluecron
  try {
    const repoRes = await gluecronApi(
      "GET",
      `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    );
    if (repoRes.status < 200 || repoRes.status >= 300) {
      attempts.push(describeHttpFailure("Merjax", repoRes.status));
    } else {
      const defaultBranch =
        branch ||
        ((repoRes.data.defaultBranch as string) ||
          (repoRes.data.default_branch as string) ||
          "main");

      const head = await readBranchHeadCommit(owner, repo, defaultBranch);
      if ("sha" in head) return { sha: head.sha, defaultBranch, source: "gluecron" };
      attempts.push(head.reason);
    }
  } catch (err) {
    attempts.push(describeThrown("Merjax", err));
  }

  // Last-ditch GitHub attempt even without a recognised token shape — many
  // public repos can be read unauthenticated, and in that case we still
  // want to be able to compute a base SHA rather than failing the whole PR.
  try {
    const result = await attemptGithubBaseBranchSha(owner, repo, branch, token, "last-ditch");
    if ("sha" in result) {
      return { sha: result.sha, defaultBranch: result.defaultBranch, source: "github" };
    }
    attempts.push(result.reason);
  } catch (err) {
    attempts.push(describeThrown("GitHub", err));
  }

  if (!token && attempts.length === 0) attempts.push("no git host token configured");

  // A Gluecron-credentialed call is about a repository on that host: its own
  // failed step (with the status) is the reason, not the anonymous GitHub
  // last-ditch 404 that follows it.
  const hostReason = !isGitHubToken(token) ? attempts.find((a) => a.startsWith("Merjax")) : undefined;

  return {
    sha: null,
    defaultBranch: branch || "main",
    source: "none",
    reason: hostReason || attempts[attempts.length - 1] || "sha resolution failed for an unknown reason",
  };
}

/**
 * Fetch a file's SHA (for upsert). Returns "" if the file does not exist
 * on that branch (caller will then PUT without a sha, creating the file).
 */
export async function fetchFileSha(
  owner: string,
  repo: string,
  path: string,
  ref: string,
  token: string
): Promise<string> {
  if (isGitHubToken(token)) {
    try {
      const ghRes = await fetchWithTimeout(
        `https://api.github.com/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
        { headers: { ...githubAuth(token), "User-Agent": "GateTest", Accept: "application/vnd.github.v3+json" } }
      );
      if (ghRes.ok) {
        const ghData = await ghRes.json() as { sha?: string };
        return ghData.sha || "";
      }
      // 404 = file doesn't exist yet — caller treats empty sha as "create"

      if (ghRes.status === 404) return "";
    } catch { /* error-ok — GitHub attempt failed — the Gluecron path below is next */ }
  }

  const qs = ref ? `?ref=${encodeURIComponent(ref)}&encoding=base64` : `?encoding=base64`;
  const res = await gluecronApi(
    "GET",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}${qs}`
  );
  if (res.status !== 200) return "";
  const payload = res.data as unknown as GluecronContentsResponse;
  return payload.sha || "";
}

type CommitState ="pending" | "success" | "failure" | "error";

/**
 * Post a commit status.
 */
export async function postStatus(
  owner: string,
  repo: string,
  sha: string,
  state: CommitState,
  context: string,
  description: string,
  _token: string,
  targetUrl?: string
): Promise<GluecronApiResponse> {
  const body: Record<string, unknown> = {
    state,
    context,
    description: (description || "").slice(0, 140),
  };
  if (targetUrl) body.target_url = targetUrl;
  return gluecronApi(
    "POST",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/statuses/${encodeURIComponent(sha)}`,
    body
  );
}

// ── The ONE GateTest PR comment (lib/pr-comment.js) ───────────────────
// Typed at the boundary: the shared definition is plain CommonJS so the
// engine, the Action and this server all import the same file.

type CommentRequest = (
  method: string,
  path: string,
  body?: Record<string, unknown>
) => Promise<{ status: number; data: unknown }>;

interface CommentPort {
  listPage(page: number, perPage: number): Promise<Array<{ id: string | number; body?: string }>>;
  update(id: string | number, body: string): Promise<{ ok: boolean; status?: number }>;
  create(body: string): Promise<{ ok: boolean; status?: number; id?: string | number }>;
  whoAmI?(): Promise<string | null>;
}

export interface CommentUpsertResult {
  ok: boolean;
  action: "updated" | "unchanged" | "created" | "failed";
  status?: number;
  commentId?: string | number | null;
  lookup: "complete" | "partial" | "failed";
  pagesRead: number;
  matches: number;
  refused: number;
  superseded: number;
  /** Marker-carrying comments another author wrote — never written to. */
  ignored: number;
  /** The other GateTest gate's comments (App vs Action) — never written to. */
  otherSource: number;
  reason?: string;
}

interface PrCommentLib {
  PR_COMMENT_MARKER: string;
  FIX_REPORT_MARKER: string;
  upsertPrComment(opts: { port: CommentPort; body: string; marker?: string; source?: "app" | "action" }): Promise<CommentUpsertResult>;
  githubCommentPort(opts: { request: CommentRequest; owner: string; repo: string; prNumber: number }): CommentPort;
  gluecronCommentPort(opts: { request: CommentRequest; owner: string; repo: string; prNumber: number }): CommentPort;
  describeUpsert(result: CommentUpsertResult): string;
}

// Relative, not `@lib/*`: tests compile this file under plain node (see
// tests/gluecron-client-resolve-sha.test.js), where the alias does not resolve.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const prCommentLib = require("../../../lib/pr-comment") as PrCommentLib;

export const PR_COMMENT_MARKER = prCommentLib.PR_COMMENT_MARKER;
export const FIX_REPORT_MARKER = prCommentLib.FIX_REPORT_MARKER;
export const describeCommentUpsert = prCommentLib.describeUpsert;

/** Gluecron's web origin — file links in a comment point here. */
export function gluecronWebBase(): string {
  return getBaseUrl();
}

function githubCommentRequest(token: string): CommentRequest {
  return async (method, apiPath, body) => {
    const res = await fetchWithTimeout(`https://api.github.com${apiPath}`, {
      method,
      headers: {
        ...githubAuth(token),
        "User-Agent": "GateTest",
        Accept: "application/vnd.github.v3+json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let data: unknown = null;
    try { data = await res.json(); } catch { data = null; } // error-ok — a body-less response (204, HTML error page) is reported by its status; the upsert reads `status`, never a missing body as success
    return { status: res.status, data };
  };
}

/**
 * Post or update THE GateTest comment of one kind on a PR: the gate verdict
 * (`PR_COMMENT_MARKER`, default) or the fix report (`FIX_REPORT_MARKER`).
 * GitHub tokens go to GitHub, everything else to Gluecron (the routing the
 * removed `postPrComment` used), unless the caller already knows the host
 * (`host: "gluecron"` — the Gluecron scan callback). Never throws; every
 * outcome is in the result.
 */
export async function upsertPrComment(
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
  token: string,
  marker: string = PR_COMMENT_MARKER,
  host: "auto" | "gluecron" = "auto"
): Promise<CommentUpsertResult> {
  const port = host === "auto" && isGitHubToken(token)
    ? prCommentLib.githubCommentPort({ request: githubCommentRequest(token), owner, repo, prNumber })
    : prCommentLib.gluecronCommentPort({
        request: (method, apiPath, payload) => gluecronApi(method, apiPath, payload),
        owner,
        repo,
        prNumber,
      });
  return prCommentLib.upsertPrComment({ port, body, marker });
}

/**
 * Create a branch off a base SHA.
 */
export async function createBranch(
  owner: string,
  repo: string,
  branchName: string,
  baseSha: string,
  token: string
): Promise<GluecronApiResponse> {
  if (isGitHubToken(token)) {
    try {
      const ghRes = await fetchWithTimeout(`https://api.github.com/repos/${owner}/${repo}/git/refs`, {
        method: "POST",
        headers: {
          ...githubAuth(token),
          "User-Agent": "GateTest",
          Accept: "application/vnd.github.v3+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: `refs/heads/${branchName}`, sha: baseSha }),
      });
      const data = await ghRes.json().catch(() => ({}));
      return { status: ghRes.status, data: data as Record<string, unknown> };
    } catch { /* error-ok — GitHub attempt failed — the Gluecron path below is next */ }

  }
  return gluecronApi(
    "POST",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs`,
    {
      ref: `refs/heads/${branchName}`,
      sha: baseSha,
    }
  );
}

/**
 * Upsert a file on a branch. If `existingSha` is given, this is an update;
 * otherwise treat as a create.
 */
export async function upsertFile(
  owner: string,
  repo: string,
  path: string,
  content: string,
  message: string,
  branch: string,
  existingSha: string | null | undefined,
  token: string
): Promise<GluecronApiResponse> {
  const contentBase64 = Buffer.from(content).toString("base64");

  if (isGitHubToken(token)) {
    try {
      const body: Record<string, unknown> = { message, content: contentBase64, branch };
      if (existingSha) body.sha = existingSha;
      const ghRes = await fetchWithTimeout(
        `https://api.github.com/repos/${owner}/${repo}/contents/${path}`,
        {
          method: "PUT",
          headers: {
            ...githubAuth(token),
            "User-Agent": "GateTest",
            Accept: "application/vnd.github.v3+json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }
      );
      const data = await ghRes.json().catch(() => ({}));
      return { status: ghRes.status, data: data as Record<string, unknown> };
    } catch { /* error-ok — GitHub attempt failed — the Gluecron path below is next */ }

  }

  const body: Record<string, unknown> = {
    message,
    content: contentBase64,

    branch,
  };
  if (existingSha) body.sha = existingSha;

  return gluecronApi(
    "PUT",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${path
      .split("/")
      .map(encodeURIComponent)
      .join("/")}`,
    body
  );
}

/**
 * Open a pull request.
 *
 * NOTE: Gluecron takes `baseBranch` / `headBranch` in the body (NOT
 * GitHub's `base` / `head`). The GitHub fallback here translates to
 * GitHub's `head` / `base` shape transparently.
 *
 * `options.draft` opens the PR as a draft. Both hosts accept the same
 * `draft` body field (Gluecron: src/core/gluecron-bridge.js
 * createPullRequest sends it the same way); it is sent only when given, so
 * every existing caller's request body is unchanged. Added 2026-10-24 for
 * the medic surgeon rung, which may only ever propose a draft.
 */
export async function openPullRequest(
  owner: string,
  repo: string,
  title: string,
  body: string,
  headBranch: string,
  baseBranch: string,
  token: string,
  options: { draft?: boolean } = {}
): Promise<GluecronApiResponse> {
  const draftField: Record<string, unknown> = options.draft === undefined ? {} : { draft: options.draft };
  if (isGitHubToken(token)) {
    try {
      const ghRes = await fetchWithTimeout(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
        method: "POST",
        headers: {
          ...githubAuth(token),
          "User-Agent": "GateTest",
          Accept: "application/vnd.github.v3+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title, body, head: headBranch, base: baseBranch, ...draftField }),
      });
      const data = await ghRes.json().catch(() => ({}));
      return { status: ghRes.status, data: data as Record<string, unknown> };
    } catch { /* error-ok — GitHub attempt failed — the Gluecron path below is next */ }

  }
  return gluecronApi(
    "POST",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
    {
      title,
      body,
      headBranch,
      baseBranch,
      ...draftField,
    }
  );
}

// ── Workflow runs, read-only (the medic, KI #119 rung a part 2) ─────────
// Gluecron only, GET only: the merge gate runs on Gluecron and GitHub main
// is frozen, so there is no GitHub fallback here on purpose. No token
// parameter: the credential is the Authorization header gluecronApi sets
// from GLUECRON_API_TOKEN, never a query parameter (the caller resolves
// auth first with resolveRepoAuth and refuses anything but Gluecron). The
// answers are read by lib/heal/ci-run.js, which accepts both the
// snake_case REST shape and the camelCase mirror.

/**
 * One workflow's runs, newest first (per-workflow, so a frequent schedule
 * cannot push the gate off page 1), optionally filtered to a branch.
 */
export async function listWorkflowRuns(
  owner: string,
  repo: string,
  { workflow, branch, perPage }: { workflow: string; branch?: string; perPage?: number }
): Promise<GluecronApiResponse> {
  const qs = new URLSearchParams();
  if (branch) qs.set("branch", branch);
  if (perPage) qs.set("per_page", String(perPage));
  const query = qs.toString();
  return gluecronApi(
    "GET",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflow)}/runs${query ? `?${query}` : ""}`
  );
}

/**
 * A run's logs with its failure summary (failedSteps, per-job steps and
 * log text). `tailLines` asks the host to keep only the last N lines of
 * each log; the caller caps the text again before any model sees it.
 */
export async function fetchWorkflowRunLogs(
  owner: string,
  repo: string,
  runId: string,
  { tailLines }: { tailLines?: number } = {}
): Promise<GluecronApiResponse> {
  const qs = tailLines ? `?tail_lines=${encodeURIComponent(String(tailLines))}` : "";
  return gluecronApi(
    "GET",
    `/api/v2/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs/${encodeURIComponent(runId)}/logs${qs}`
  );
}

/**
 * Ping the unauthenticated /api/hooks/ping endpoint. Used by the admin
 * health check to separate "Gluecron is reachable" from "our token is
 * valid" — if ping works but /api/v2/user fails, we have an auth issue;
 * if ping fails we have a connectivity / outage issue.
 */
export async function pingGluecron(): Promise<GluecronApiResponse> {
  const baseUrl = getBaseUrl();
  return httpsJsonRequest(baseUrl, {
    path: "/api/hooks/ping",
    method: "GET",
    headers: {
      "User-Agent": "GateTest/1.2.0 (+gluecron-ping)",
      Accept: "application/json",
    },
  });
}
