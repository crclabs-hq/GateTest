"use strict";

/**
 * Public-repo snapshot — read a whole public GitHub repository with ONE
 * unauthenticated HTTPS request, no git-host credential involved.
 *
 * WHY THIS EXISTS (KI #100 / #101, 2026-08-18): the free-scan funnel read a
 * PUBLIC repo through `git/trees` + up to 60 Contents-API calls, every one of
 * them authenticated with the box's PAT. When that PAT went 401 the whole top
 * of the funnel died — for every repo on earth — even though nothing about a
 * public repository requires a credential to read. A credential must never be
 * a single point of failure for reading data that is public by definition.
 *
 * `https://codeload.github.com/{owner}/{repo}/tar.gz/{ref}` serves the archive
 * anonymously (it is what "Download ZIP" and `gh repo clone` fall back to),
 * is NOT metered against the 60-req/hour anonymous API budget the way
 * `api.github.com` calls are, and hands back paths AND contents together —
 * so a caller gets the ENTIRE tree in one round-trip instead of a 60-file
 * sample. Faster, more complete, and credential-free.
 *
 * Node has gzip built in (`zlib`) and tar is a 512-byte-block format simple
 * enough to read in ~40 lines, so this adds no dependency (Boss Rule #2).
 *
 * Bounded on purpose: `maxBytes` caps the compressed download, `maxFileBytes`
 * skips single huge files, `maxFiles` caps the number of text files kept, and
 * `deadlineMs` bounds wall-clock. Binary files (NUL byte in the first 8 KiB)
 * are recorded in `paths` but not in `contents`, exactly like the Contents-API
 * path which returned "" for them. When a cap is hit `truncated` is set and
 * `warning` says so — never silent partial coverage (Bible Forbidden #16).
 */

const zlib = require("node:zlib");
const { githubCredential, bearerHeaderFor, bearerHeaderForRedirect } = require("./host-credential");
const { readWithRetry } = require("./host-read");
const { TarStreamParser, snapshotDigestsComplete, resolveMaxLockfileBytes, resolveMaxLockfileBudgetBytes, field, octal, looksBinary } = require("./tar-stream-parse");
const { unsafeArchiveEntryReason } = require("./scan-git-hardening");
const { SnapshotSpool } = require("./snapshot-spool");

const DEFAULT_MAX_BYTES = 40 * 1024 * 1024; // compressed archive cap
const { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_LOCKFILE_BYTES, DEFAULT_LOCKFILE_BUDGET_BYTES, LOCKFILE_NAMES, isLockfilePath, createLockfileTextBudget } = require("./snapshot-limits");
const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_DEADLINE_MS = 20_000;
const BLOCK = 512;

function tarballUrl(owner, repo, ref, token) {
  const o = encodeURIComponent(owner);
  const r = encodeURIComponent(repo);
  const f = encodeURIComponent(ref || "HEAD");
  // A credential that does not belong to GitHub (our Gluecron token) is no
  // credential here: it neither selects the API endpoint nor is ever sent.
  token = githubCredential(token);
  // With a credential, use the API archive endpoint — it serves PRIVATE repos
  // too and 302s to a signed codeload URL (fetch drops the Authorization
  // header on that cross-origin hop, which is exactly right). Without one,
  // go straight to codeload: anonymous, unmetered, public repos only.
  return token
    ? `https://api.github.com/repos/${o}/${r}/tarball/${f}`
    : `https://codeload.github.com/${o}/${r}/tar.gz/${f}`;
}

/**
 * Parse a POSIX/GNU tar buffer into { path → Buffer } for regular files.
 * Handles ustar `prefix`, GNU long names (`L`), and PAX extended headers
 * (`x`) well enough for GitHub archives, which use the latter for long paths.
 * Strips the leading `{repo}-{sha}/` component GitHub adds to every entry.
 */
function parseTar(buf, { maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles } = {}) {
  const lockfileCap = resolveMaxLockfileBytes(maxLockfileBytes, maxFileBytes);
  const lockfileBudget = createLockfileTextBudget({ maxBytes: resolveMaxLockfileBudgetBytes(maxLockfileBudgetBytes) });
  const entries = new Map();
  const allPaths = [];
  const skipped = new Map(); // path -> "oversize" | "binary": listed, never read
  // sha256 of each oversize file, hashed from the archive bytes already in memory (never loaded as text).
  // Without it an edit to a file over the per-file limit has no digest on either side and the change
  // detector cannot see it (measured 2026-11-21: Tallrig PR 9604 changed docs/STATUS.md, 2.98 MB, and
  // the scan recorded 3 changed files of 4). Oversize only: a changed image is not a "not judged" PR.
  const oversizeDigests = new Map();
  const oversizeSizes = new Map();
  let truncated = false;
  let off = 0;
  let pendingLongName = null;
  let paxPath = null;

  while (off + BLOCK <= buf.length) {
    const header = buf.subarray(off, off + BLOCK);
    if (header.every((b) => b === 0)) break; // end-of-archive marker
    let size = octal(header, 124, 12);
    if (!Number.isSafeInteger(size) || size < 0) size = 0;
    const type = String.fromCharCode(header[156] || 48);
    let name = field(header, 0, 100);
    const magic = field(header, 257, 6);
    if (magic.startsWith("ustar")) {
      const prefix = field(header, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const dataStart = off + BLOCK;
    const dataEnd = dataStart + size;
    const data = buf.subarray(dataStart, Math.min(dataEnd, buf.length));
    off = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === "L") { pendingLongName = data.toString("utf8").replace(/\0+$/, ""); continue; }
    if (type === "x" || type === "g") {
      // PAX: records of the form "<len> key=value\n"
      const text = data.toString("utf8");
      const m = /(?:^|\n)\d+ path=([^\n]*)/.exec(text);
      if (m && type === "x") paxPath = m[1];
      continue;
    }
    if (pendingLongName) { name = pendingLongName; pendingLongName = null; }
    if (paxPath) { name = paxPath; paxPath = null; }
    if (type !== "0" && type !== "\0" && type !== "7") continue; // dirs, links, etc.
    if (unsafeArchiveEntryReason(name) !== null) continue;

    // Drop the archive's top-level "{repo}-{ref}/" directory.
    const slash = name.indexOf("/");
    const rel = slash === -1 ? name : name.slice(slash + 1);
    if (!rel || unsafeArchiveEntryReason(rel) !== null) continue;
    allPaths.push(rel);
    const fileLimit = isLockfilePath(rel) ? lockfileCap : maxFileBytes;
    // The reason a listed file is never read (Doctrine 6): reported on every verdict by gate-verdict.js.
    if (size > fileLimit) {
      if (looksBinary(data)) { skipped.set(rel, "binary"); continue; }
      skipped.set(rel, "oversize");
      oversizeDigests.set(rel, require("crypto").createHash("sha256").update(data).digest("hex"));
      oversizeSizes.set(rel, size);
      continue;
    }
    if (looksBinary(data)) { skipped.set(rel, "binary"); continue; }
    if (entries.size >= maxFiles) { truncated = true; continue; }
    if (!lockfileBudget.admit(rel, size).admitted) { skipped.set(rel, "lockfile-budget"); truncated = true; continue; }
    entries.set(rel, Buffer.from(data));
  }
  return { entries, allPaths, truncated, skipped, oversizeDigests, oversizeSizes, lockfileBudget: lockfileBudget.summary() };
}

/**
 * The Accept header of a GitHub archive request. api.github.com answers an `application/octet-stream`
 * Accept on /tarball/ with HTTP 415 (measured 2026-11-24 on the box, installation token, private repo:
 * octet-stream 415; no Accept, a wildcard and the vnd.github media type all 302), so the credentialed
 * endpoint is asked with GitHub's own media type; codeload's anonymous archive keeps octet-stream.
 */
function tarballAccept(url) {
  return new URL(url).hostname === "api.github.com" ? "application/vnd.github+json" : "application/octet-stream";
}

/**
 * Download + parse a public repo snapshot.
 *
 * @returns {Promise<{ paths: string[], contents: Map<string,string>, truncated: boolean, warning: string|null, source: 'tarball' }>}
 * @throws Error with a caller-facing message when the archive is unavailable
 *   (private repo / no such repo → 404; upstream outage; caps exceeded).
 */
async function fetchPublicRepoSnapshot(owner, repo, ref = "HEAD", opts = {}) {
  const { fetchImpl = globalThis.fetch, token: offeredToken = "", maxBytes = DEFAULT_MAX_BYTES, maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles = DEFAULT_MAX_FILES, maxRetainedBytes, maxTotalBytes, deadlineMs = DEFAULT_DEADLINE_MS } = opts;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`invalid repository name ${owner}/${repo}`);
  }
  // Credentials are bound to their host (host-credential.js): whatever the
  // caller offered, only a GitHub credential survives into a GitHub request.
  const token = githubCredential(offeredToken);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), deadlineMs);
  let res;
  try {
    const url = tarballUrl(owner, repo, ref, token);
    const headers = { "User-Agent": "GateTest", Accept: tarballAccept(url), ...bearerHeaderFor(url, token) };
    res = await fetchImpl(url, {
      headers,
      redirect: "follow",
      signal: ac.signal,
    });
    if (!res.ok) {
      // `.httpStatus` lets the caller tell "the host said 404" from a network
      // failure without reading the message (Doctrine #5: no substring sniffing).
      if (res.status === 404) {
        throw httpError(token
          ? `archive for ${owner}/${repo}@${ref} not found (404) — the repository does not exist, the ref is wrong, or the credential cannot see it`
          : `public archive for ${owner}/${repo}@${ref} not found (404) — the repository is private, does not exist, or the ref is wrong`, 404);
      }
      if (res.status === 401 || res.status === 403) {
        throw httpError(`archive for ${owner}/${repo}@${ref} refused (HTTP ${res.status}) — GateTest's git-host credential was rejected or rate-limited; this is our configuration, not your repository`, res.status);
      }
      throw httpError(`public archive for ${owner}/${repo}@${ref} unavailable (HTTP ${res.status})`, res.status);
    }
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > maxBytes) {
      throw new Error(`public archive for ${owner}/${repo} is ${declared} bytes compressed — over the ${maxBytes}-byte snapshot cap`);
    }
    return await readStreamedSnapshot(res, { label: `public archive for ${owner}/${repo}`, maxBytes, maxFileBytes, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles, maxRetainedBytes, maxTotalBytes, spoolOpt: opts.spool, ac, source: token ? "tarball-auth" : "tarball" });
  } finally {
    clearTimeout(timer);
  }
}

// ── gitlab.com support (board item, PR #599 follow-up: "GitLab URLs are ─────
// recognised but not fetched") ──────────────────────────────────────────────
// isGitRepoUrl (scan-worker.js) has recognised gitlab.com URLs since #599;
// nothing downstream knew how to fetch one, so every such scan retried and
// dead-lettered. This is the fetch: gitlab.com's own archive endpoint,
// unauthenticated, PUBLIC projects only — no dependency, no credential
// (Boss Rule #2). Self-hosted GitLab is out of scope: `isGitlabProjectPath`
// only validates the PATH, the caller is responsible for having matched the
// hostname against exactly "gitlab.com" first (scan-executor.ts), so a
// self-hosted instance never reaches this function in the first place.
//
// GitLab's archive wraps entries in the same shape GitHub's tarball does —
// one top-level "{project}-{sha}/" directory — so the existing `parseTar`
// handles both formats unmodified; only the request URL and error wording
// differ, which is why this stays a sibling function rather than a
// parameter added to `fetchPublicRepoSnapshot` (whose owner/repo split
// doesn't fit an arbitrary-depth `group/subgroup/project` path anyway).

function gitlabTarballUrl(projectPath, ref) {
  return `https://gitlab.com/api/v4/projects/${encodeURIComponent(projectPath)}/repository/archive.tar.gz?sha=${encodeURIComponent(ref)}`;
}

/** Every path segment must be a safe git-host slug — same shape check as
 *  owner/repo above, applied per segment so a subgroup path can't smuggle
 *  `..` or a query string into the URL we build. */
function isValidGitlabProjectPath(projectPath) {
  if (typeof projectPath !== "string" || !projectPath) return false;
  const segments = projectPath.split("/");
  if (segments.length < 2) return false; // at minimum <namespace>/<project>
  // "." and ".." are valid matches of the charset below but must still be
  // rejected — otherwise "../evil/x" smuggles a traversal segment past a
  // charset check the same way the owner/repo validation above guards against.
  return segments.every((s) => s !== "." && s !== ".." && /^[A-Za-z0-9_.-]+$/.test(s));
}

/** Attach the HTTP status to a thrown Error so callers can tell "the host
 *  said no" (401/403/404 → gluecron-client.ts/scan-executor.ts report
 *  `gitlab:not-accessible`, never retried) apart from a network failure
 *  (no `.httpStatus` → the normal retry/dead-letter classification in
 *  scan-queue-store.js applies, same as any other host). */
function httpError(message, status) {
  const err = new Error(message);
  err.httpStatus = status;
  return err;
}

/**
 * Download + parse a PUBLIC gitlab.com project's archive. `ref` must
 * already be a real branch/tag/sha — unlike GitHub's codeload, GitLab's
 * archive endpoint has no "HEAD" alias, so the caller (gluecron-client.ts's
 * `loadGitlabRepoFiles`) resolves the default branch before calling this.
 *
 * @returns {Promise<{ paths: string[], contents: Map<string,string>, truncated: boolean, warning: string|null, source: 'gitlab-tarball' }>}
 * @throws Error — `.httpStatus` set for a host-refused request (401/403/404),
 *   unset for a network/decompression/cap failure.
 */
async function fetchPublicGitlabSnapshot(projectPath, ref, opts = {}) {
  const { fetchImpl = globalThis.fetch, maxBytes = DEFAULT_MAX_BYTES, maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles = DEFAULT_MAX_FILES, maxRetainedBytes, maxTotalBytes, deadlineMs = DEFAULT_DEADLINE_MS } = opts;
  if (!isValidGitlabProjectPath(projectPath)) {
    throw new Error(`invalid gitlab project path ${projectPath}`);
  }
  if (!ref || typeof ref !== "string") {
    throw new Error(`fetchPublicGitlabSnapshot: a resolved ref is required for ${projectPath}`);
  }
  const target = `${projectPath}@${ref}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), deadlineMs);
  try {
    const headers = { "User-Agent": "GateTest", Accept: "application/octet-stream" };
    const res = await fetchImpl(gitlabTarballUrl(projectPath, ref), {
      headers,
      redirect: "follow",
      signal: ac.signal,
    });
    if (!res.ok) {
      if (res.status === 404) {
        throw httpError(`public archive for ${target} not found (404) — the project is private, does not exist, or the ref is wrong`, 404);
      }
      if (res.status === 401 || res.status === 403) {
        throw httpError(`public archive for ${target} refused (HTTP ${res.status}) — the project is private or access-restricted`, res.status);
      }
      throw httpError(`public archive for ${target} unavailable (HTTP ${res.status})`, res.status);
    }
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > maxBytes) {
      throw new Error(`public archive for ${target} is ${declared} bytes compressed — over the ${maxBytes}-byte snapshot cap`);
    }
    return await readStreamedSnapshot(res, { label: `public archive for ${target}`, maxBytes, maxFileBytes, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles, maxRetainedBytes, maxTotalBytes, spoolOpt: opts.spool, ac, source: "gitlab-tarball" });
  } finally {
    clearTimeout(timer);
  }
}

// ── Merjax / Gluecron archive (host-parity with the GitHub tarball above) ───
// One request for the whole tree instead of one read per file: all of
// GateTest's requests leave one address and share one rate bucket on the host,
// and a per-file scan exhausted it (measured 2026-11-14: 429 on tree, base and
// commit status). The host allows one archive in flight per client address and
// answers 429/503 + Retry-After when busy; that is retried, not a failure.
// Entries are wrapped in one "{repo}-{short}/" directory, which parseTar strips.

const ARCHIVE_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 3;
const ARCHIVE_RETRY_POLICY = Object.freeze({ maxAttempts: 6, maxTotalWaitMs: 60_000 });

function gluecronArchiveUrl(baseUrl, owner, repo, ref) {
  const refPath = String(ref || "HEAD").split("/").map(encodeURIComponent).join("/");
  return `${String(baseUrl).replace(/\/+$/, "")}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/archive/${refPath}.tar.gz`;
}

/** One request, following redirects by hand: the credential is re-decided for
 *  every hop (bearerHeaderFor), so it never reaches another origin. */
async function archiveRequest(startUrl, token, fetchImpl, signal) {
  let url = startUrl;
  let from = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // The credential follows a redirect only to the host's declared canonical
    // name (host-credential.js CANONICAL_GIT_HOSTS); any other hop re-decides.
    const auth = from ? bearerHeaderForRedirect(from, url, token) : bearerHeaderFor(url, token);
    const headers = { "User-Agent": "GateTest", Accept: "application/octet-stream", ...auth };
    const res = await fetchImpl(url, { headers, redirect: "manual", signal });
    const location = res.status >= 300 && res.status < 400 ? res.headers && res.headers.get && res.headers.get("location") : null;
    if (!location) return res;
    from = url;
    url = new URL(location, url).toString();
  }
  return { status: 508, headers: { get: () => null } };
}

// The GitHub and GitLab tarball paths above read through the same streaming reader (readStreamedSnapshot, below).
const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024; // compressed transfer bound
const DEFAULT_MAX_RETAINED_BYTES = 96 * 1024 * 1024; // kept text bound (memory)

/** Yield the response body as Buffers, enforcing the transfer bound. An early
 *  exit (throw, or the consumer stopping) cancels the body so the socket closes. */
const STOP = Symbol("archive-stop");

async function* bodyChunks(res, maxDownloadBytes, label, ac, stop) {
  const declared = Number(res.headers.get("content-length") || 0);
  const over = () => new Error(`${label} exceeded the ${maxDownloadBytes}-byte snapshot cap`);
  if (declared > maxDownloadBytes) throw new Error(`${label} is ${declared} bytes compressed — over the ${maxDownloadBytes}-byte snapshot cap`);
  if (!(res.body && typeof res.body.getReader === "function")) {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxDownloadBytes) throw over();
    yield Buffer.from(ab);
    return;
  }
  const reader = res.body.getReader();
  let total = 0;
  let finished = false;
  try {
    for (;;) {
      // A failure elsewhere (the parser, gunzip) must not wait on a body that
      // has gone quiet: stop wins the race and the finally below cancels it.
      const r = await Promise.race([reader.read(), stop]);
      if (r === STOP) return;
      const { done, value } = r;
      if (done) { finished = true; return; }
      total += value.byteLength;
      if (total > maxDownloadBytes) { ac.abort(); throw over(); }
      yield Buffer.from(value);
    }
  } finally {
    if (!finished) await Promise.resolve(reader.cancel()).catch(() => {});
  }
}

/** Pipe the body through gunzip into the incremental tar parser. Any failure
 *  aborts the request, cancels the body (bodyChunks) and destroys gunzip. */
async function streamArchive(res, parser, maxDownloadBytes, label, ac, maxInflatedBytes = maxDownloadBytes * 8) {
  const gunzip = zlib.createGunzip();
  let failed = null;
  let inflated = 0;
  const done = new Promise((resolve, reject) => {
    gunzip.on("data", (c) => {
      inflated += c.length;
      if (inflated > maxInflatedBytes) {
        gunzip.destroy();
        reject(new Error(`${label} could not be decompressed (more than ${maxInflatedBytes} bytes once decompressed)`));
        return;
      }
      try { parser.push(c); } catch (err) { gunzip.destroy(); reject(err); }
    });
    gunzip.on("end", resolve);
    gunzip.on("error", (err) => reject(new Error(`${label} could not be decompressed (${err && err.message ? err.message : "gunzip failed"})`)));
  });
  const stop = new Promise((resolve) => {
    done.catch((err) => { failed = err; resolve(STOP); });
  });
  try {
    for await (const chunk of bodyChunks(res, maxDownloadBytes, label, ac, stop)) {
      if (failed) throw failed;
      if (!gunzip.write(chunk)) await Promise.race([new Promise((r) => gunzip.once("drain", r)), done]);
    }
    gunzip.end();
    await done;
    try { parser.finish(); } catch (err) { throw new Error(`${label}: ${err.message}`); }
  } catch (err) {
    ac.abort();
    gunzip.destroy();
    throw err;
  }
}

function archiveWarning(p, maxFiles, maxRetainedBytes) {
  if (p.endMissing) {
    return "The repository archive ended without its end-of-archive marker, so it may have been cut short — the files read are real, but a file missing from it is not proven absent or unchanged; the remainder was not checked.";
  }
  const lb = p.lockfileBudget && p.lockfileBudget.summary();
  if (!p.truncated) return null;
  if (p.truncatedBy === "lockfile-budget" && lb && lb.notCheckedNotice) return lb.notCheckedNotice;
  if (p.truncatedBy === "bytes") {
    return `Repository text is over the ${maxRetainedBytes}-byte retained limit — snapshot kept ${p.contents.size} text files; findings in the rest are not reported.`;
  }
  return `Repository has more than ${maxFiles} text files — snapshot kept the first ${maxFiles}; scans may miss findings in the remainder.`;
}

async function readStreamedSnapshot(res, { label, maxBytes, maxFileBytes, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles, maxRetainedBytes, maxTotalBytes, spoolOpt, ac, source }) {
  const spool = spoolOpt === false ? null : new SnapshotSpool();
  let done = false;
  try {
    const maxInflated = maxBytes * 8;
    const retainedLimit = typeof maxRetainedBytes === "number" && Number.isFinite(maxRetainedBytes) && maxRetainedBytes > 0 ? Math.min(Math.floor(maxRetainedBytes), maxInflated) : maxInflated;
    const parser = new TarStreamParser({ maxFileBytes, maxLockfileBytes, ...(maxLockfileBudgetBytes !== undefined ? { maxLockfileBudgetBytes } : {}), maxFiles, maxRetainedBytes: retainedLimit, ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}), spool });
    await streamArchive(res, parser, maxBytes, label, ac, maxInflated);
    const warning = archiveWarning(parser, maxFiles, retainedLimit);
    done = true;
    return { paths: parser.paths, contents: parser.contents, digests: parser.digests, truncated: parser.truncated, endMissing: parser.endMissing, warning, skipped: parser.skipped, oversizeDigests: parser.oversizeDigests, oversizeSizes: parser.oversizeSizes, truncatedBy: parser.truncatedBy, lockfileBudget: parser.lockfileBudget.summary(), source, spool, dispose: () => { if (spool) spool.dispose(); } };
  } finally {
    if (!done && spool) spool.dispose(); // a failed read leaves nothing on disk
  }
}

/**
 * Download + parse a repository from a Merjax/Gluecron archive, streamed:
 * body -> gunzip -> incremental tar parser, so a repository larger than memory
 * (screenshots, vendored binaries) is read without buffering the archive.
 *
 * @param {string} owner @param {string} repo @param {string} ref commit sha or branch
 * @param {{baseUrl:string, token?:string, fetchImpl?:Function, retry?:object, maxDownloadBytes?:number, maxBytes?:number, maxRetainedBytes?:number, maxFileBytes?:number, maxFiles?:number, onlyPaths?:Set<string>}} opts
 *   `onlyPaths` re-reads just those paths (no retention budget). `maxDownloadBytes` (alias `maxBytes`) bounds the compressed transfer and throws; `maxRetainedBytes`
 *   bounds kept text and only truncates. `retry` is host-read's readWithRetry deps (deadlineMs absolute, sleep, now, onThrottle, policy).
 * @returns {Promise<{ paths: string[], contents: Map<string,string>, truncated: boolean, warning: string|null, source: 'gluecron-archive' }>}
 * @throws Error with `.httpStatus` when the host refused (404, or 429/503 after the retries).
 */
async function fetchGluecronArchiveSnapshot(owner, repo, ref, opts = {}) { // retired-ok: existing export name
  const { baseUrl, token = "", fetchImpl = globalThis.fetch, retry = {}, maxBytes, maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles = DEFAULT_MAX_FILES, maxRetainedBytes = DEFAULT_MAX_RETAINED_BYTES, maxTotalBytes, onlyPaths = null } = opts;
  const maxDownloadBytes = opts.maxDownloadBytes || maxBytes || DEFAULT_MAX_DOWNLOAD_BYTES;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) throw new Error(`invalid repository name ${owner}/${repo}`);
  if (!baseUrl) throw new Error("fetchGluecronArchiveSnapshot: a base URL is required");
  const label = `git-host archive for ${owner}/${repo}@${ref}`;
  const url = gluecronArchiveUrl(baseUrl, owner, repo, ref);
  const now = retry.now || Date.now;
  const budget = retry.deadlineMs ? Math.max(1, retry.deadlineMs - now()) : ARCHIVE_TIMEOUT_MS;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.min(budget, ARCHIVE_TIMEOUT_MS));
  try {
    const policy = { ...ARCHIVE_RETRY_POLICY, ...(retry.policy || {}) };
    const got = await readWithRetry(() => archiveRequest(url, token, fetchImpl, ac.signal), { ...retry, policy });
    if (got.kind !== "ok") {
      const status = typeof got.status === "number" ? got.status : undefined;
      throw httpError(`${label} ${got.kind === "absent" ? "not found (404) — the host has no such repository or ref, or no archive route" : `unavailable (${got.error || "no answer"}) after ${got.attempts} attempt(s)`}`, status);
    }
    // Kept text goes to a disk spool as it streams past, never into this process's heap (snapshot-spool.js);
    // `spool: false` keeps the old in-memory Map (tests, a caller that wants plain strings).
    const spool = opts.spool === false ? null : new SnapshotSpool();
    let done = false;
    try {
      const maxInflatedBytes = opts.maxInflatedBytes || maxDownloadBytes * 8;
      const parser = new TarStreamParser({ maxFileBytes, maxLockfileBytes, ...(maxLockfileBudgetBytes !== undefined ? { maxLockfileBudgetBytes } : {}), maxFiles, maxRetainedBytes, ...(maxTotalBytes !== undefined ? { maxTotalBytes } : {}), ...(opts.maxEntries ? { maxEntries: opts.maxEntries } : {}), onlyPaths, spool });
      await streamArchive(got.response, parser, maxDownloadBytes, label, ac, maxInflatedBytes);
      const warning = archiveWarning(parser, maxFiles, maxRetainedBytes);
      done = true;
      // `digests`: sha256 of every text file the archive carried, kept or not (tar-stream-parse.js).
      // `dispose` removes the spool; the caller that ends the run with the files calls it (releaseSpoolsOf).
      return { paths: parser.paths, contents: parser.contents, digests: parser.digests, truncated: parser.truncated, endMissing: parser.endMissing, warning, skipped: parser.skipped, oversizeDigests: parser.oversizeDigests, oversizeSizes: parser.oversizeSizes, truncatedBy: parser.truncatedBy, lockfileBudget: parser.lockfileBudget.summary(), source: "gluecron-archive", spool, dispose: () => { if (spool) spool.dispose(); } }; // retired-ok: compatibility identifier
    } finally {
      if (!done && spool) spool.dispose(); // a failed read leaves nothing on disk
    }
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  fetchPublicRepoSnapshot,
  parseTar,
  tarballUrl,
  fetchGluecronArchiveSnapshot,
  snapshotDigestsComplete,
  gluecronArchiveUrl,
  fetchPublicGitlabSnapshot,
  gitlabTarballUrl,
  isValidGitlabProjectPath,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_LOCKFILE_BYTES,
  DEFAULT_LOCKFILE_BUDGET_BYTES,
  DEFAULT_MAX_FILES,
  LOCKFILE_NAMES,
  isLockfilePath,
};
