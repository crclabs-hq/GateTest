/**
 * HN reply assistant — drafter.
 *
 * Composes a Claude prompt that takes:
 *   - the new HN comment (text, author, parent context)
 *   - voice examples (Craig's past HN comments)
 *   - product knowledge (the Show HN body, pricing, honest limitations)
 *
 * and produces a draft reply.
 *
 * The draft is ALWAYS prefixed with `[DRAFT — REVIEW BEFORE POSTING]`
 * so it cannot accidentally be pasted unedited.
 *
 * The drafter does NOT call Claude when `_anthropicCall` is injected
 * (tests). In production it invokes the Anthropic SDK with the
 * approved model (claude-sonnet-5 per Bible v1.43).
 */

"use strict";

// All model calls route through canonical src/core/ai-gateway.js (ADR-030 / GT-S.17).
const { callModel, untrusted, scrubError } = require("../../../../src/core/ai-gateway");
const { CHEAP_MODEL } = require("../engine-models");
const { price: catalogPrice } = require("../product-catalog.ts");
// Every field fetched from Hacker News is third-party text: it is wrapped by the
// one guard (prompt-injection-guard.js), never interpolated bare.
const { wrapUntrusted, scanOutputForLeaks, ANTI_INJECTION_PREAMBLE } = require("../prompt-injection-guard");
// Daily server-key ceiling (Usage Doctrine Meter 3, rule 9): this caller spends
// GateTest's own key, so it atomically reserves before and settles/releases after.
const { reserveServerSpend, settleServerSpend, releaseServerSpend, describeNotChecked } = require("../server-spend-guard");
const { modules: { total: TOTAL_MODULES } } = require("../../data/site-stats.json");

const DRAFT_BANNER = "[DRAFT — REVIEW BEFORE POSTING]";
const MAX_VOICE_EXAMPLES = 8;
const MAX_VOICE_CHARS_PER_EXAMPLE = 600;

/**
 * Compose the system prompt from voice examples + product knowledge.
 */
function composeSystemPrompt({ voiceExamples = [], productContext = {} } = {}) {
  const examples = voiceExamples
    .slice(0, MAX_VOICE_EXAMPLES)
    .map((e, i) => `[Example ${i + 1}]\n${wrapUntrusted("voice-example", String((e && e.text) || "").slice(0, MAX_VOICE_CHARS_PER_EXAMPLE))}`)
    .join("\n\n");

  const pc = {
    productName: productContext.productName || "GateTest",
    tagline: productContext.tagline ||
      "Most code-quality tools tell you what's broken. We open the pull request that fixes it.",
    moduleCount: productContext.moduleCount || 110,
    tiers: productContext.tiers || [
      { name: "Quick", price: catalogPrice("quick"), modules: "4" },
      { name: "Full", price: catalogPrice("full"), modules: "all 110, scan-only" },
      { name: "Scan + Fix", price: catalogPrice("scan_fix"), modules: "auto-fix PR + pair-review" },
      { name: "Forensic Scan", price: catalogPrice("nuclear"), modules: "per-finding Claude diagnosis + attack-chain correlation + CISO report" },
    ],
    honestLimitations: productContext.honestLimitations || [
      "We don't beat CodeQL on deep multi-hop taint analysis. We win on breadth, speed, and the auto-fix.",
      "Mutation testing + chaos pass ship via GitHub Action only, not the website Forensic scan.",
      "We don't claim 'most reliable scanner' yet. We've built the continuous reliability framework; the track record starts now.",
      "Penetration testing and SOC 2 compliance scanning are separate future products — not built, not sold today.",
    ],
  };

  return [
    ANTI_INJECTION_PREAMBLE,
    "You are drafting Hacker News comment replies for Craig (HN username: McCracken49), founder of GateTest.",
    "",
    "Match Craig's voice from these examples. Do not invent facts. Be specific, concrete, honest. Acknowledge limitations openly when relevant.",
    "",
    "Style rules:",
    "- Direct, no marketing speak. HN punishes hype.",
    `- Concrete numbers when claiming things (${TOTAL_MODULES} modules, $99/scan, etc.)`,
    "- Concede points the commenter has right — never argue for the sake of arguing.",
    "- If the commenter raises a feature we don't have yet, say so and add it to the public roadmap.",
    "- If they ask about a competitor we honestly lose to (CodeQL on deep taint), say so.",
    "- Length: ~80-250 words for substantive comments. Shorter for thanks / one-liner replies.",
    "- No emojis. No '!' overuse. No 'great question'. No 'feel free to'.",
    "- End with a question or specific offer when it invites further engagement.",
    "",
    `Product context — ${pc.productName}:`,
    `- Tagline: ${pc.tagline}`,
    `- ${pc.moduleCount} modules, one config, one bill`,
    `- Tiers: ${pc.tiers.map((t) => `${t.name} ${t.price} (${t.modules})`).join(" / ")}`,
    "- Free CLI on npm: npx -p @gatetest/cli gatetest --suite quick",
    "",
    "Honest limitations (raise these proactively when relevant — don't hide them):",
    ...pc.honestLimitations.map((l) => `- ${l}`),
    "",
    "Craig's voice — recent HN comments:",
    "",
    examples || "(no examples yet — match the style rules above)",
  ].join("\n");
}

/**
 * Compose the user prompt for a single new HN comment.
 */
function composeUserPrompt({ comment }) {
  const parentChunk = comment.parentText
    ? `Parent comment (the message this is replying to):\n${wrapUntrusted("parent-author", comment.parentAuthor || "anon")}\n${wrapUntrusted("parent-comment", String(comment.parentText).slice(0, 800))}\n\n`
    : "";
  return [
    "A new HN reply landed on the Show HN thread. Draft Craig's response.",
    "",
    parentChunk,
    "New comment:",
    wrapUntrusted("comment-author", comment.author || "anon"),
    wrapUntrusted("comment-id", comment.id),
    wrapUntrusted("comment-text", String(comment.text || "").slice(0, 2000)),
    "",
    "Draft Craig's reply. Plain text, no markdown, no banner — the system will add the banner.",
  ].join("\n");
}

/**
 * Draft a reply to a single new comment.
 *
 * @param {object} args
 * @param {object} args.comment              new comment from the watcher
 * @param {Array<object>} [args.voiceExamples]
 * @param {object} [args.productContext]
 * @param {function} [args._anthropicCall]   injectable Claude caller for tests
 * @returns {Promise<{ draft: string, model: string, comment: object }>}
 */
async function draftReply({
  comment,
  voiceExamples = [],
  productContext = {},
  _anthropicCall,
  _fetchImpl,
  _timeoutMs,
}) {
  if (!comment || !comment.id || !comment.text) {
    throw new TypeError("draftReply: comment.id + comment.text required");
  }
  const systemPrompt = composeSystemPrompt({ voiceExamples, productContext });
  const userPrompt = composeUserPrompt({ comment });

  const caller = _anthropicCall || ((args) => defaultAnthropicCall({ ...args, fetchImpl: _fetchImpl, timeoutMs: _timeoutMs }));
  const { text, model } = await caller({ systemPrompt, userPrompt });

  // ALWAYS prefix with the review banner. No exception. No override.
  // A model output carrying a key or an internal URL is redacted before it
  // reaches the operator; the draft is never posted by code (a human posts).
  const body = scanOutputForLeaks(String(text || "")).redacted || String(text || "");
  const draft = `${DRAFT_BANNER}\n\n${body.trim()}`;

  return {
    draft,
    model,
    comment: {
      id: comment.id,
      author: comment.author,
      textSnippet: (comment.text || "").slice(0, 200),
    },
  };
}

/**
 * Default model caller — routes through canonical `src/core/ai-gateway.js`
 * with server-key spend reservation and secret redaction.
 * Throws if no API key set so tests don't accidentally hit the API.
 */
async function defaultAnthropicCall({ systemPrompt, userPrompt, fetchImpl, timeoutMs }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key || !key.trim()) {
    throw new Error("ANTHROPIC_API_KEY not set — pass _anthropicCall in tests or set the env var");
  }
  if (typeof fetchImpl !== "function" && typeof globalThis.fetch !== "function") {
    throw new Error("no fetch available in runtime");
  }
  const model = CHEAP_MODEL;

  // At the ceiling the draft is NOT produced; both HN routes catch a throw
  // and show it as this comment's error, so the reason reaches the operator.
  const estimatedInputTokens = Math.max(1, Math.ceil((String(systemPrompt || "").length + String(userPrompt || "").length) / 4));
  let reservation = null;
  const meter = {
    check: async () => {
      reservation = await reserveServerSpend({
        route: "hn-reply-drafter",
        model,
        estimatedInputTokens,
        estimatedOutputTokens: 800,
      });
      if (!reservation.allowed) {
        return { allowed: false, reason: `HN reply drafting ${describeNotChecked(reservation).message}` };
      }
      return { allowed: true };
    },
  };

  const gw = await callModel({
    model,
    maxTokens: 800,
    system: systemPrompt,
    messages: [{ role: "user", content: untrusted("hn_comment_prompt", userPrompt) }],
    apiKey: key,
    keySource: "server",
    meter,
    fetchImpl: typeof fetchImpl === "function" ? fetchImpl : undefined,
    ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
  });

  if (!gw.ok) {
    if (reservation && reservation.allowed) await releaseServerSpend(reservation, { reason: "call-failed" });
    if (gw.code === "PROVIDER_ERROR") {
      throw new Error(`Anthropic API ${gw.httpStatus}: ${scrubError(gw.reason, key)}`);
    }
    if (gw.code === "INVALID_RESPONSE") throw new Error("Anthropic API returned unparseable JSON");
    throw new Error(scrubError(gw.reason || gw.code, key));
  }
  if (gw.data && gw.data.error) {
    if (reservation && reservation.allowed) await releaseServerSpend(reservation, { reason: "call-failed" });
    const msg = typeof gw.data.error === "string" ? gw.data.error : (gw.data.error.message || gw.data.error.type || "unknown");
    throw new Error(`Anthropic API error: ${scrubError(msg, key)}`);
  }
  const data = gw.data;
  if (!data || !Array.isArray(data.content)) {
    if (reservation && reservation.allowed) await releaseServerSpend(reservation, { reason: "call-failed" });
    throw new Error("Anthropic API response missing content array");
  }

  if (data.usage) {
    await settleServerSpend(reservation, {
      route: "hn-reply-drafter",
      model,
      inputTokens: data.usage.input_tokens,
      outputTokens: data.usage.output_tokens,
    });
  } else {
    await releaseServerSpend(reservation, { reason: "usage-missing" });
  }
  const text = data.content
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n")
    .trim();
  return { text, model };
}

module.exports = {
  draftReply,
  composeSystemPrompt,
  composeUserPrompt,
  defaultAnthropicCall,
  DRAFT_BANNER,
  MAX_VOICE_EXAMPLES,
};
