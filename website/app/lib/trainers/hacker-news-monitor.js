/**
 * Hacker News monitor — trainer #7 in the GateTest flywheel.
 * Searches the public HN Algolia API for GateTest mentions, competitor mentions,
 * and QA/SAST/CI pain points; classifies intent; drafts review-only responses
 * (never auto-posted); and emits JSON + markdown reports.
 */
"use strict";

const { SITE_URL } = require("../site-url");
const { redactSecrets } = require("../../../../src/modules/secrets");
const { maskForPush } = require("./push-scan-policy");
const { notCheckedLines, createWarnOnce, runTrainerCli } = require("./not-checked");
const { mdTable, escapeRegex } = require("./trainer-io");

const HN_ALGOLIA_BASE = "https://hn.algolia.com/api/v1/search_by_date";
const warnOnce = createWarnOnce("hacker-news-monitor");

// Both domains deliberately kept so legacy .ai mentions still surface.
const DEFAULT_QUERIES = {
  gatetest: ["gatetest", "gatetest.io", "gatetest.ai"],
  competitors: ["Snyk", "SonarQube", "Semgrep", "CodeQL", "DeepSource", "Codacy", "Veracode", "Checkmarx"],
  painPoints: [
    "false positive", "false positives", "too slow", "too expensive",
    "doesn't work", "doesnt work", "broken CI", "blocked my push",
    "hate SonarQube", "hate Snyk", "linter is broken",
  ],
  ourCategory: [
    "static analysis tool", "SAST tool", "code review AI",
    "auto-fix PR", "AI code review", "developer painkiller",
  ],
};

// Intent classification signals (checked in INTENT_ORDER: most specific first).
const INTENT_SIGNALS = {
  bug: [/\bbug\b/i, /\bbroken\b/i, /\bfalse positive/i, /\bcrash/i, /\bdoesn'?t work\b/i, /\bgave me an error\b/i, /\bfails on\b/i],
  "feature-request": [
    /\bwish (it|gatetest|this) (could|did|supported|handled)\b/i,
    /\bcan it (do|support|handle)\b/i,
    /\bwould be (nice|great|cool) if\b/i,
    /\bneeds? to support\b/i,
    /\bmissing\b.{0,30}\bfeature\b/i,
  ],
  criticism: [/\boverpriced\b/i, /\btoo expensive\b/i, /\bI hate\b/i, /\bworse than\b/i, /\bdon'?t recommend\b/i, /\bnot impressed\b/i, /\bmoney grab\b/i],
  question: [/^\s*how (do|does|can)\b/im, /\bcan someone explain\b/i, /\bdoes gatetest\b.{0,50}\?/i, /\bany experience with\b/i, /\bis (it|gatetest) (any )?good\b/i],
  praise: [/\blove (it|this|gatetest)\b/i, /\bsaved (me|us|my)\b/i, /\bgame[- ]changer\b/i, /\bbest (sast|linter|code review)\b/i, /\bgreat (tool|product)\b/i, /\bworth (it|every penny)\b/i],
};

const INTENT_ORDER = ["bug", "criticism", "feature-request", "question", "praise"];

async function searchHN({ query, windowHours = 24, _fetch, _now, hitsPerPage = 50 } = {}) {
  if (!query || typeof query !== "string") throw new TypeError("searchHN: query is required");
  const fetchImpl = _fetch || (typeof fetch === "function" ? fetch : null);
  if (!fetchImpl) throw new Error("searchHN: no fetch available; pass _fetch for tests");
  const now = _now ? _now() : Date.now();
  const sinceUnix = Math.floor((now - windowHours * 3600_000) / 1000);
  const params = new URLSearchParams({
    query,
    hitsPerPage: String(Math.min(hitsPerPage, 1000)),
    numericFilters: `created_at_i>${sinceUnix}`,
    tags: "(story,comment)",
    // Exact words only: default typo tolerance matched "Snyk" to "Skyking"/"Snake".
    typoTolerance: "false",
  });
  const url = `${HN_ALGOLIA_BASE}?${params.toString()}`;
  const res = await fetchImpl(url);
  if (!res || !res.ok) {
    return { hits: [], queryUsed: url, error: `HN API returned ${res ? res.status : "no response"}` };
  }
  const data = await res.json();
  return { hits: Array.isArray(data.hits) ? data.hits : [], queryUsed: url };
}

function classifyIntent(text) {
  if (!text || typeof text !== "string") return "neutral";
  for (const intent of INTENT_ORDER) {
    if (INTENT_SIGNALS[intent].some((re) => re.test(text))) return intent;
  }
  return "neutral";
}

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

// Redact real secrets and host push-scan shapes before keeping scraped text.
const keep = (value) => maskForPush(redactSecrets(value));
function normaliseHit(hit) {
  return {
    objectId: hit.objectID || null,
    author: keep(hit.author || "unknown"),
    type: hit.comment_text ? "comment" : "story",
    title: hit.title ? keep(stripHtml(hit.title)) : null,
    text: keep(hitText(hit)),
    url: keep(hit.url || (hit.objectID ? `https://news.ycombinator.com/item?id=${hit.objectID}` : null)),
    points: typeof hit.points === "number" ? hit.points : null,
    numComments: typeof hit.num_comments === "number" ? hit.num_comments : null,
    storyId: hit.story_id || null,
    createdAt: hit.created_at || null,
    createdAtUnix: typeof hit.created_at_i === "number" ? hit.created_at_i : null,
  };
}

function mentionsTerm(hit, term) {
  if (!hit || !term) return false;
  const re = new RegExp(`(^|[^a-z0-9])${escapeRegex(term)}($|[^a-z0-9])`, "i");
  return [hit.title, hit.text, hit.url].some((s) => typeof s === "string" && re.test(s));
}

async function searchOrReason(args) {
  try {
    const r = await searchHN(args);
    return r.error ? { hits: [], error: r.error } : r;
  } catch (err) {
    return { hits: [], error: (err && err.message) || String(err) };
  }
}

const DRAFT_BUILDERS = new Map([
  ["bug", (handle) => `${handle}, thanks for flagging this — we'd like to dig in. ` +
    `If you can share a repo URL (or even just the module that fired falsely), we'll ship the fix in the next release. ` +
    `In the meantime you can suppress this rule on the offending line with a per-line marker (see docs).`],
  ["feature-request", (handle) => `${handle}, we're tracking this. Would you mind opening a GitHub issue at ` +
    `https://github.com/crclabs-hq/gatetest/issues so the request lands in our public backlog? ` +
    `If we can replicate it from a small example we usually ship in days, not weeks.`],
  ["criticism", (handle) => `${handle}, that's fair feedback. We hear "too expensive" specifically about the higher tiers; ` +
    `we have a free CLI and a $29 Quick Scan tier so you can try every check before any meaningful spend. ` +
    `If you can share the specific friction we'd like to fix it.`],
  ["question", (handle, mention) => `${handle}, happy to help. Short version: ${String(mention.text ?? "").slice(0, 60)}... — ` +
    `the long version is in the docs at ${SITE_URL}. Want a more specific answer? ` +
    `Drop the exact use case and we'll come back with a concrete walk-through.`],
  ["praise", (handle) => `${handle}, really appreciated. If there's anything you wish we did differently, ` +
    `that's the feedback that makes the next sprint sharper.`],
]);

function draftResponse(mention = {}) {
  const banner = "[DRAFT FOR CRAIG REVIEW — DO NOT POST]";
  const handle = mention.author && mention.author !== "unknown" ? `@${mention.author}` : "Hi";
  const builder = DRAFT_BUILDERS.get(mention.intent);
  const body = builder ? builder(handle, mention) :
    `${handle}, thanks for engaging with the thread. If there's specific friction ` +
    `with GateTest we'd love to hear about it directly — support@gatetest.io.`;
  return `${banner}\n${body}`;
}

function aggregatePainPoints(hits, painPoints) {
  const result = [];
  for (const phrase of painPoints) {
    const re = new RegExp(escapeRegex(phrase), "i");
    const examples = [];
    let count = 0;
    for (const hit of hits) {
      if (re.test(hit.text)) {
        count += 1;
        if (examples.length < 3) examples.push({ objectId: hit.objectId, url: hit.url, snippet: hit.text.slice(0, 200) });
      }
    }
    if (count > 0) result.push({ phrase, count, examples });
  }
  return result.sort((a, b) => b.count - a.count);
}

async function monitor({ queries = DEFAULT_QUERIES, windowHours = 24, _fetch, _now } = {}) {
  const now = _now ? _now() : Date.now();
  const gatetestHits = [];
  const competitorHits = {};
  const allHits = [];
  const notChecked = [];
  let searchHitsDiscarded = 0;

  for (const q of queries.gatetest || []) {
    const { hits, error } = await searchOrReason({ query: q, windowHours, _fetch, _now });
    if (error) notChecked.push({ input: "hn-algolia", reason: `search for "${q}" failed (${error}), so its mentions were not read` });
    for (const raw of hits) {
      const hit = normaliseHit(raw);
      if (hit.text.toLowerCase().includes("gatetest")) {
        const intent = classifyIntent(hit.text);
        gatetestHits.push({ ...hit, intent, draftResponse: draftResponse({ ...hit, intent }) });
        allHits.push(hit);
      } else {
        searchHitsDiscarded += 1;
      }
    }
  }

  for (const competitor of queries.competitors || []) {
    const { hits, error } = await searchOrReason({ query: competitor, windowHours, _fetch, _now });
    if (error) notChecked.push({ input: "hn-algolia", reason: `search for "${competitor}" failed (${error}), so its mentions were not read` });
    competitorHits[competitor] = [];
    for (const raw of hits) {
      const hit = normaliseHit(raw);
      if (!mentionsTerm(hit, competitor)) { searchHitsDiscarded += 1; continue; }
      competitorHits[competitor].push({ ...hit, intent: classifyIntent(hit.text) });
      allHits.push(hit);
    }
  }

  const painPointAggregation = aggregatePainPoints(allHits, queries.painPoints || []);
  const dedupedHits = new Map();
  for (const h of allHits) if (h.objectId) dedupedHits.set(h.objectId, h);

  return {
    generatedAt: new Date(now).toISOString(),
    windowHours,
    notChecked,
    summary: {
      totalUniqueHits: dedupedHits.size,
      searchHitsDiscarded,
      gatetestMentions: gatetestHits.length,
      competitorMentions: Object.fromEntries(Object.entries(competitorHits).map(([k, v]) => [k, v.length])),
      painPointsFound: painPointAggregation.length,
    },
    gatetestMentions: gatetestHits,
    competitorMentions: competitorHits,
    painPoints: painPointAggregation,
    actionItems: gatetestHits
      .filter((m) => m.intent === "bug" || m.intent === "criticism" || m.intent === "feature-request")
      .map((m) => ({ intent: m.intent, url: m.url, snippet: m.text.slice(0, 200), suggestedDraftResponse: m.draftResponse })),
  };
}

function renderMarkdown(report) {
  const s = report.summary || {};
  const lines = [
    "# Hacker News monitor", "",
    `Generated: ${report.generatedAt} · window: last ${report.windowHours}h`, "",
    ...notCheckedLines(report.notChecked),
    `- **GateTest mentions:** ${s.gatetestMentions || 0}`,
    `- **Unique hits scanned:** ${s.totalUniqueHits || 0}`,
  ];
  if (s.searchHitsDiscarded) lines.push(`- **Search hits discarded (term not in the post itself):** ${s.searchHitsDiscarded}`);
  lines.push(`- **Competitor pain-points found:** ${s.painPointsFound || 0}`, "");

  if ((report.actionItems || []).length > 0) {
    lines.push("## Action items (drafts — FOR CRAIG REVIEW, never auto-posted)", "");
    for (const a of report.actionItems) {
      lines.push(`### ${a.intent} — ${a.url}`, "", `> ${a.snippet.replace(/\n/g, " ")}`, "", `**Suggested draft:** ${a.suggestedDraftResponse}`, "");
    }
  } else if ((report.notChecked || []).length > 0) {
    lines.push('_NOT CHECKED: at least one search failed (listed above), so "no mentions" is not known._', "");
  } else {
    lines.push("_No GateTest bug / criticism / feature-request mentions in this window._", "");
  }

  const competitors = Object.entries(s.competitorMentions || {}).filter(([, n]) => n > 0);
  if (competitors.length > 0) {
    lines.push("## Competitor mention volume", "", ...mdTable(["Competitor", "Mentions"], competitors), "");
  }
  if ((report.painPoints || []).length > 0) {
    lines.push("## Aggregated pain-points (opportunity signals)", "");
    for (const p of report.painPoints.slice(0, 10)) {
      lines.push(`- **${p.painPoint || p.phrase || "unknown"}** — ${p.count || p.hits?.length || 0} hits`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

if (require.main === module) {
  runTrainerCli({ run: monitor, renderMarkdown, latestFilename: "hacker-news-latest.json", warnOnce });
}

module.exports = {
  monitor, renderMarkdown, searchHN, classifyIntent, draftResponse,
  aggregatePainPoints, normaliseHit, mentionsTerm, stripHtml, hitText,
  DEFAULT_QUERIES, INTENT_SIGNALS,
};
