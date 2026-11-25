"use strict";

/**
 * GitHub's side of the webhook, read-only (App JWT, no installation needed).
 *
 * Our own DB can only say "the newest push we received is N days old". It
 * cannot tell GitHub-is-silent from GitHub-sends-but-we-reject (a secret
 * mismatch answers 401) from nobody-installed. GitHub keeps the delivery log:
 *   GET /app/hook/config           url + content type (the secret is never read out)
 *   GET /app/hook/deliveries       status, status_code, event, delivered_at
 *   GET /app/installations         how many installations exist
 *
 * Three-state (Doctrine 1): green, red with reasons, or NOT CHECKED with the
 * reason. Nothing is cached across requests (Forbidden #2): the caller reads
 * it per admin request, each call under a 5 s timeout. Payloads, headers and
 * response bodies of deliveries are never fetched into the output.
 *
 * Split in two so the route can run the GitHub calls in parallel with the DB
 * reads: fetchGithubAppRaw() talks to GitHub, classifyGithubAppHealth() is a
 * pure judgement that also takes our own last-accepted event time.
 */

const { siteUrl } = require("./site-url");
const { githubAuthHeader } = require("./host-credential");

/** The route the App posts to: website/app/api/webhook/route.ts. */
const WEBHOOK_PATH = "/api/webhook";
const DEFAULT_MAX_AGE_HOURS = 48;
const LAST_N = 20;
const CALL_TIMEOUT_MS = 5000;

const notChecked = (reason) => ({ state: "not-checked", reason });

function maxAgeHours(env) {
  const n = Number((env || {}).GATETEST_GITHUB_DELIVERY_MAX_AGE_HOURS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_AGE_HOURS;
}

function defaultSignJwt() {
  // Lazy: github-app.ts is the one JWT signer (Doctrine 4) and is TypeScript.
  return require("./github-app").createAppJwt();
}

async function getJson(fetchImpl, jwt, url) {
  const res = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/vnd.github+json", "User-Agent": "GateTest-health", ...githubAuthHeader(jwt) },
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (res.status !== 200) throw new Error(`GET ${new URL(url).pathname} answered ${res.status}`);
  return res.json();
}

/** The GitHub calls only. Never throws: a failure is `not-checked` with its reason. */
async function fetchGithubAppRaw({ env = process.env, fetchImpl = globalThis.fetch, signJwt = defaultSignJwt } = {}) {
  if (!env.GATETEST_APP_ID || !env.GATETEST_PRIVATE_KEY) {
    return notChecked("GATETEST_APP_ID or GATETEST_PRIVATE_KEY is not set, so GitHub's delivery log cannot be read");
  }
  try {
    const jwt = signJwt();
    const [hook, deliveries, installs] = await Promise.all([
      getJson(fetchImpl, jwt, "https://api.github.com/app/hook/config"),
      getJson(fetchImpl, jwt, "https://api.github.com/app/hook/deliveries?per_page=100"),
      getJson(fetchImpl, jwt, "https://api.github.com/app/installations?per_page=100"),
    ]);
    if (!Array.isArray(deliveries) || !Array.isArray(installs)) throw new Error("GitHub answered a shape this check does not know");
    // Pick only the fields we judge; no payload, header or body field is carried.
    return {
      state: "ok",
      hookUrl: typeof hook?.url === "string" ? hook.url : "",
      installations: installs.length,
      deliveries: deliveries.map((d) => ({
        status: String(d.status ?? ""),
        statusCode: Number(d.status_code),
        event: String(d.event ?? ""),
        action: d.action == null ? null : String(d.action),
        deliveredAt: String(d.delivered_at ?? ""),
      })),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return notChecked(`GitHub's delivery log could not be read: ${msg.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").slice(0, 200)}`);
  }
}

const classOf = (code) => (code >= 200 && code < 300 ? "2xx" : code >= 300 && code < 400 ? "3xx" : code >= 400 && code < 500 ? "4xx" : code >= 500 && code < 600 ? "5xx" : "other");

function hookFacts(hookUrl, base) {
  let u = null;
  try {
    u = new URL(hookUrl);
  } catch {
    u = null; // error-ok — an unparseable URL is reported as "not ours"
  }
  const ours = new URL(base);
  return {
    host: u ? u.host : null,
    isOurs: !!u && u.host === ours.host,
    pathIsOurs: !!u && u.pathname.replace(/\/+$/, "") === WEBHOOK_PATH,
  };
}

/**
 * Pure judgement. `lastAcceptedAt` is our own newest received push (DB), or null.
 * @param {any} raw
 * @param {{ lastAcceptedAt?: string | null, nowMs?: number, env?: Record<string, string | undefined>, base?: string }} [ctx]
 * @returns {any}
 */
function classifyGithubAppHealth(raw, { lastAcceptedAt = null, nowMs = Date.now(), env = process.env, base = siteUrl() } = {}) {
  if (!raw || raw.state !== "ok") return raw || notChecked("no read was made");
  const limitMs = maxAgeHours(env) * 3600 * 1000;
  const hook = hookFacts(raw.hookUrl, base);
  const sorted = raw.deliveries.filter((d) => Number.isFinite(Date.parse(d.deliveredAt))).sort((a, b) => Date.parse(b.deliveredAt) - Date.parse(a.deliveredAt));
  const last = sorted.slice(0, LAST_N);
  const failed = last.filter((d) => classOf(d.statusCode) !== "2xx");
  const classes = { "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, other: 0 };
  for (const d of sorted) classes[classOf(d.statusCode)] += 1;
  const newest = sorted[0] || null;
  const newestAgeMs = newest ? nowMs - Date.parse(newest.deliveredAt) : null;
  const acceptedMs = lastAcceptedAt ? Date.parse(lastAcceptedAt) : NaN;
  const reasons = [];

  if (!hook.isOurs) reasons.push(`the App's webhook URL points at ${hook.host || "an unreadable URL"}, not ${new URL(base).host}`);
  else if (!hook.pathIsOurs) reasons.push(`the App's webhook URL path is not ${WEBHOOK_PATH}`);

  if (failed.length > 0) {
    const f = failed[0];
    let why = `GitHub is delivering but our endpoint rejects it: ${f.statusCode || f.status || "no status"} (${failed.length} of last ${last.length})`;
    if (f.statusCode === 401) why += "; the webhook secret in GitHub and GITHUB_WEBHOOK_SECRET differ";
    reasons.push(why);
  }
  if (raw.installations > 0 && (newest === null || newestAgeMs > limitMs)) {
    reasons.push(newest === null ? "the App is installed but GitHub has no delivery on record" : `the App is installed but GitHub's newest delivery is older than ${maxAgeHours(env)} h`);
  }
  if (newest && newestAgeMs <= limitMs && !(nowMs - acceptedMs <= limitMs)) {
    reasons.push(`GitHub sent a delivery within ${maxAgeHours(env)} h but our last accepted push is ${Number.isFinite(acceptedMs) ? "older" : "absent"}`);
  }

  return {
    state: "ok",
    verdict: reasons.length ? "red" : "green",
    reasons,
    facts: {
      hookHost: hook.host,
      hookIsOurs: hook.isOurs,
      hookPathIsOurs: hook.pathIsOurs,
      installations: raw.installations,
      newestDeliveredAt: newest ? newest.deliveredAt : null,
      statusClasses: classes,
      newestFailure: failed[0] ? { event: failed[0].event, statusCode: failed[0].statusCode } : null,
      failedOfLast: failed.length,
      lastCount: last.length,
      note: raw.installations === 0 ? "no installations: nothing is expected to arrive" : null,
    },
  };
}

module.exports = { fetchGithubAppRaw, classifyGithubAppHealth, WEBHOOK_PATH, DEFAULT_MAX_AGE_HOURS, LAST_N, CALL_TIMEOUT_MS };
