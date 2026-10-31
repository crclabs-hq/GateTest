'use strict';

/**
 * Where a crawl's wall-clock went. A meter is a plain accumulator handed down
 * to the request helpers, which add to it; it is per crawl (never module
 * state), so concurrent crawls cannot mix their numbers.
 *
 *   politenessMs     slept before a request because the host had rate-limited us earlier
 *   retryAfterMs     slept after a 429 / 503+Retry-After, per the header (capped)
 *   networkMs        spent inside requests (excludes the two sleeps above)
 *   requests         requests made
 *   rateLimitResponses  429 / 503+Retry-After responses seen
 *   http429          of those, the 429s
 *   retryAfter       the raw Retry-After header values seen
 *   limited          each 429 / 503+Retry-After seen: { url, status, retryAfter }
 */
function createMeter() {
  return { politenessMs: 0, retryAfterMs: 0, networkMs: 0, requests: 0, rateLimitResponses: 0, http429: 0, retryAfter: [], limited: [] };
}

function addMeter(into, from) {
  for (const k of ['politenessMs', 'retryAfterMs', 'networkMs', 'requests', 'rateLimitResponses', 'http429']) into[k] += from[k];
  into.retryAfter.push(...from.retryAfter);
  into.limited.push(...from.limited);
  return into;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

/** Each URL the site rate-limited, once, with the Retry-After it sent (null: none); at most 50. */
function limitedUrls(limited) {
  const byUrl = new Map();
  for (const l of limited) if (!byUrl.has(l.url)) byUrl.set(l.url, { url: l.url, status: l.status, retryAfter: l.retryAfter });
  return [...byUrl.values()].slice(0, 50);
}

/**
 * The crawl-level summary. `pageTimings` are the per-page records; `pageMeter`
 * is the sum of the page fetches' meters, `subMeter` the meter of every
 * asset / link request, `subrequestWallMs` the wall clock spent making them.
 */
function summariseTiming({ totalCrawlMs, pageTimings, pageMeter, subMeter, subrequestWallMs }) {
  const ttfb = pageTimings.map((p) => p.ttfbMs).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const politenessDelayMs = pageMeter.politenessMs + subMeter.politenessMs;
  const retryAfterWaitMs = pageMeter.retryAfterMs + subMeter.retryAfterMs;
  const pageNetworkMs = pageMeter.networkMs;
  const subrequestNetworkMs = Math.max(0, subrequestWallMs - subMeter.politenessMs - subMeter.retryAfterMs);
  const accounted = politenessDelayMs + retryAfterWaitMs + pageNetworkMs + subrequestNetworkMs;
  return {
    totalCrawlMs,
    pages: pageTimings.length,
    medianTtfbMs: percentile(ttfb, 50),
    p95TtfbMs: percentile(ttfb, 95),
    http429: pageMeter.http429 + subMeter.http429,
    rateLimitResponses: pageMeter.rateLimitResponses + subMeter.rateLimitResponses,
    retryAfterSeen: [...pageMeter.retryAfter, ...subMeter.retryAfter].slice(0, 20),
    http429Urls: limitedUrls([...pageMeter.limited, ...subMeter.limited]),
    breakdownMs: {
      pageNetwork: pageNetworkMs,
      subrequestNetwork: subrequestNetworkMs,
      politenessDelay: politenessDelayMs,
      retryAfterWait: retryAfterWaitMs,
      other: Math.max(0, totalCrawlMs - accounted),
    },
  };
}

/** The one human line for the summary (console check and markdown report). */
function timingLine(t) {
  const s = (ms) => `${(ms / 1000).toFixed(1)}s`;
  const b = t.breakdownMs;
  const ttfb = t.medianTtfbMs === null ? 'no TTFB recorded' : `TTFB median ${t.medianTtfbMs}ms, p95 ${t.p95TtfbMs}ms`;
  return `${t.pages} page(s) in ${s(t.totalCrawlMs)} — ${ttfb}; ${t.http429} HTTP 429; ` +
    `page fetches ${s(b.pageNetwork)}, asset/link checks ${s(b.subrequestNetwork)}, ` +
    `politeness delay ${s(b.politenessDelay)}, Retry-After waits ${s(b.retryAfterWait)}, other ${s(b.other)}`;
}

module.exports = { createMeter, addMeter, summariseTiming, timingLine };
