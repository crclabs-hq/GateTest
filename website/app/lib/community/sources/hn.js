"use strict";

/**
 * Hacker News Algolia community source (ADR-038 §5.1, §5.3, §8, §9; GT-C.36).
 * One definition shared by the Community collector and trainers/hacker-news-monitor.js.
 */

const { guardedFetch } = require("../../guarded-fetch");
const { botUserAgent } = require("../../../../../src/core/site-url");
const { WELL_FORMED_EMPTY, okSourceResult, notCheckedSourceResult, assertAllowedSourceUrl } = require("./contract");

const name = "hn";
const hosts = Object.freeze(["hn.algolia.com"]);
const HN_ALGOLIA_BASE = "https://hn.algolia.com/api/v1/search_by_date";
const DEFAULT_HITS_PER_PAGE = 50;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const HTML_ENTITIES = {
  "&quot;": '"', "&#x27;": "'", "&#39;": "'",
  "&amp;": "&", "&lt;": "<", "&gt;": ">", "&#x2f;": "/",
};

function stripHtml(s) {
  if (!s || typeof s !== "string") return "";
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:quot|#x27|#39|amp|lt|gt|#x2F);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] || m)
    .replace(/\s+/g, " ")
    .trim();
}

function hitText(hit) {
  return hit ? stripHtml(hit.comment_text || hit.story_text || hit.title || "") : "";
}

function safeMentionUrl(rawUrl, itemId) {
  if (typeof rawUrl === "string" && rawUrl.trim()) {
    try {
      const parsed = new URL(rawUrl.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") return rawUrl.trim();
    } catch { /* error-ok: invalid hit.url falls back to safe HN item link */ }
  }
  return itemId ? `https://news.ycombinator.com/item?id=${itemId}` : null;
}

function formatPostedAt(createdAt, createdAtUnix) {
  if (typeof createdAt === "string" && createdAt.trim()) return createdAt;
  if (createdAtUnix == null) return null;
  const d = new Date(createdAtUnix * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function normaliseMention(hit) {
  if (!hit || typeof hit !== "object") return null;
  const itemId = hit.objectID != null ? String(hit.objectID).trim() : "";
  const isComment = hit.comment_text != null || (Array.isArray(hit._tags) && hit._tags.includes("comment"));
  const createdAtUnix = typeof hit.created_at_i === "number" && Number.isFinite(hit.created_at_i) ? hit.created_at_i : null;
  const rawTitle = hit.title || hit.story_title || null;
  return {
    source: name,
    item_id: itemId || null,
    kind: isComment ? "comment" : "story",
    url: safeMentionUrl(hit.url, itemId),
    thread_id: hit.story_id != null ? String(hit.story_id) : (!isComment && itemId ? itemId : null),
    parent_id: hit.parent_id != null ? String(hit.parent_id) : null,
    author: typeof hit.author === "string" && hit.author.trim() ? hit.author.trim() : "unknown",
    title: rawTitle ? stripHtml(rawTitle) : null,
    body_text: hitText(hit),
    posted_at: formatPostedAt(hit.created_at, createdAtUnix),
    created_at_i: createdAtUnix,
    points: typeof hit.points === "number" ? hit.points : null,
    num_comments: typeof hit.num_comments === "number" ? hit.num_comments : null,
  };
}

function buildSearchUrl({ query, kind = "search", cursor, sinceUnix, exclusiveSince = false, ceiling, hitsPerPage = DEFAULT_HITS_PER_PAGE, page = 0, baseUrl = HN_ALGOLIA_BASE } = {}) {
  const params = new URLSearchParams();
  if (kind === "thread-watch") {
    const storyId = String(query || "").trim();
    if (!/^\d+$/.test(storyId)) return { ok: false, reason: `invalid thread-watch story id: ${storyId}` };
    params.set("tags", `story_${storyId}`);
  } else {
    const q = typeof query === "string" ? query.trim() : "";
    if (!q) return { ok: false, reason: "query is required" };
    params.set("query", q);
    params.set("tags", "(story,comment)");
    // Exact words only: default typo tolerance matched "Snyk" to "Skyking"/"Snake".
    params.set("typoTolerance", "false");
  }
  params.set("hitsPerPage", String(Math.max(1, Math.min(Number(hitsPerPage) || DEFAULT_HITS_PER_PAGE, 1000))));
  const filters = [];
  const lower = sinceUnix != null ? sinceUnix : cursor;
  if (typeof lower === "number" && Number.isFinite(lower) && lower >= 0) {
    filters.push(`created_at_i${exclusiveSince ? ">" : ">="}${Math.floor(lower)}`);
  }
  if (typeof ceiling === "number" && Number.isFinite(ceiling) && ceiling >= 0) {
    filters.push(`created_at_i<=${Math.floor(ceiling)}`);
  }
  if (filters.length > 0) params.set("numericFilters", filters.join(","));
  if (Number.isInteger(page) && page > 0) params.set("page", String(page));
  return { ok: true, url: `${baseUrl}?${params.toString()}` };
}

function createBoundedSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(externalSignal.reason || new Error("aborted"));
  if (externalSignal) {
    if (externalSignal.aborted) onAbort();
    else externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs) : null;
  return {
    signal: controller.signal,
    cleanup() {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
    },
  };
}

async function cancelBody(response) {
  try {
    if (response && response.body && !response.bodyUsed && typeof response.body.cancel === "function") {
      await response.body.cancel();
    }
  } catch { /* error-ok: releasing unread response body */ }
}

async function readBoundedJson(response, maxBytes, signal) {
  const rawLen = response.headers && typeof response.headers.get === "function" ? response.headers.get("content-length") : null;
  const declared = rawLen != null && /^\d+$/.test(String(rawLen).trim()) ? Number(String(rawLen).trim()) : null;
  if (declared != null && declared > maxBytes) {
    await cancelBody(response);
    return { ok: false, reason: `response body exceeded ${maxBytes} bytes (content-length: ${declared})` };
  }
  try {
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : (ArrayBuffer.isView(value) ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(value));
        total += buf.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => { /* error-ok: aborting oversized stream */ });
          return { ok: false, reason: `response body exceeded ${maxBytes} bytes` };
        }
        chunks.push(buf);
      }
      return { ok: true, data: JSON.parse(Buffer.concat(chunks, total).toString("utf8")) };
    }
    if (typeof response.text === "function") {
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > maxBytes) return { ok: false, reason: `response body exceeded ${maxBytes} bytes` };
      return { ok: true, data: JSON.parse(text) };
    }
    const data = await response.json();
    if (Buffer.byteLength(JSON.stringify(data ?? null), "utf8") > maxBytes) {
      return { ok: false, reason: `response body exceeded ${maxBytes} bytes` };
    }
    return { ok: true, data };
  } catch (err) {
    if (signal && signal.aborted) {
      const r = signal.reason;
      return { ok: false, reason: (r && r.message) || String(r || "request aborted") };
    }
    return { ok: false, reason: `malformed JSON: ${(err && err.message) || String(err)}` };
  }
}

async function searchAlgolia(opts = {}) {
  const built = buildSearchUrl(opts);
  if (!built.ok) return notCheckedSourceResult(built.reason);
  const url = built.url;
  const hostCheck = assertAllowedSourceUrl(url, hosts);
  if (!hostCheck.ok) return notCheckedSourceResult(hostCheck.reason, { queryUsed: url });

  const fetchImpl = opts.fetch || opts._fetch || null;
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const maxBytes = Number.isFinite(opts.maxResponseBytes) && opts.maxResponseBytes > 0 ? Math.floor(opts.maxResponseBytes) : MAX_RESPONSE_BYTES;
  const { signal, cleanup } = createBoundedSignal(opts.signal, timeoutMs);
  const guardOpts = { follow: false };
  if (fetchImpl) guardOpts.fetchImpl = fetchImpl;
  if (opts.dnsAdapter) guardOpts.dnsAdapter = opts.dnsAdapter;
  else if (fetchImpl) guardOpts.validate = async (u) => assertAllowedSourceUrl(u, hosts);

  let data;
  try {
    let response;
    try {
      ({ response } = await guardedFetch(url, { headers: { "user-agent": botUserAgent("community-hn"), accept: "application/json" }, signal }, guardOpts));
    } catch (err) {
      return notCheckedSourceResult((err && err.message) || String(err), { queryUsed: url });
    }
    if (!response || !response.ok) {
      await cancelBody(response);
      const status = response ? response.status : null;
      return notCheckedSourceResult(`HN API returned ${status ?? "no response"}`, { queryUsed: url, httpStatus: status });
    }
    const parsed = await readBoundedJson(response, maxBytes, signal);
    if (!parsed.ok) return notCheckedSourceResult(parsed.reason, { queryUsed: url });
    data = parsed.data;
  } finally {
    cleanup();
  }

  if (!data || typeof data !== "object" || !Array.isArray(data.hits)) {
    return notCheckedSourceResult("malformed Algolia response: missing hits array", { queryUsed: url });
  }
  const items = data.hits.map(normaliseMention).filter((m) => m && m.item_id);
  return okSourceResult(items, {
    queryUsed: url,
    rawHits: data.hits,
    page: typeof data.page === "number" ? data.page : (opts.page || 0),
    nbPages: typeof data.nbPages === "number" ? data.nbPages : null,
    nbHits: typeof data.nbHits === "number" ? data.nbHits : items.length,
  });
}

async function fetchSince(querySpec, cursor, opts = {}) {
  const spec = typeof querySpec === "string"
    ? { kind: "search", query: querySpec }
    : (querySpec && typeof querySpec === "object" ? querySpec : {});
  return searchAlgolia({ ...opts, kind: spec.kind || "search", query: spec.query, cursor });
}

module.exports = {
  name, hosts, HN_ALGOLIA_BASE, DEFAULT_HITS_PER_PAGE, DEFAULT_TIMEOUT_MS, MAX_RESPONSE_BYTES, WELL_FORMED_EMPTY,
  stripHtml, hitText, normaliseMention, buildSearchUrl, searchAlgolia, fetchSince,
};
