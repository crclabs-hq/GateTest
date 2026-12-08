/**
 * AI code review module — flagship, calls Claude API for real bug discovery.
 *
 * Honest skip when ANTHROPIC_API_KEY is absent. Never fake-passes.
 */

import type { ModuleRunner, ModuleContext, ModuleOutput, RepoFile } from "./types";
import { classifyAnthropicError, formatAnthropicError } from "../anthropic-error";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { priceFor } = require("../budget-tracker");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FALLBACK_MODEL, callWithRefusalFallback, CHEAP_MODEL } = require("../engine-models") as {
  FALLBACK_MODEL: string; callWithRefusalFallback: (opts: Record<string, unknown>) => Promise<FallbackAttempt>; CHEAP_MODEL: string;
};
type GatewayResponse = {
  ok: boolean; status: string; code?: string; httpStatus?: number; reason?: string;
  data?: Record<string, unknown>; text?: string;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { callModel, untrusted, scrubError } = require("../../../../src/core/ai-gateway") as {
  callModel: (opts: Record<string, unknown>) => Promise<GatewayResponse>;
  untrusted: (label: string, value: unknown) => unknown;
  scrubError: (raw: unknown, apiKey?: string) => string;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildAiReviewPrompt, screenGeneratedArtifact } = require("../fix-path-screening") as {
  buildAiReviewPrompt: (files: RepoFile[]) => string;
  screenGeneratedArtifact: (original: string, generated: string) => { ok: boolean };
};

// This module spends GateTest's own key on a customer's hosted scan, so it
// sits under the daily server-key ceiling like every other automatic server-key
// caller (Usage Doctrine Meter 3, rule 9), EXCEPT on a paid tier: a customer who
// paid for Full, Scan+Fix or Forensic gets the review they paid for, the ceiling
// never takes it away, and their spend is never booked on the server account
// (it would pause chat, medic and watches). "Paid" is the server-set
// `isPaidRun()` (verified payment or paid entitlement), never a tier name or a
// ctx field; every other run is unpaid, so it is gated and booked. At the ceiling only
// the AI step is skipped; the deterministic modules of the same scan still run
// (Forbidden #25).
type FallbackAttempt = {
  ok: boolean; response: ParsedApiResult | null; model: string; retried: boolean;
  refused: boolean; fallbackRefused: boolean; fallbackBlocked: boolean; fallbackBlockedReason: string | null;
};
type SpendReservation = { allowed: boolean; reserved?: boolean; reservationId?: string | null; reason: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkServerSpend, recordServerSpend, reserveServerSpend, settleServerSpend, releaseServerSpend, describeNotChecked, isPaidRun, executeWithFallbackRetry } = require("../server-spend-guard") as {
  checkServerSpend: (opts: { sql?: unknown; now?: Date }) => Promise<{ allowed: boolean; reason: string }>;
  recordServerSpend: (opts: { route: string; model: string; inputTokens: number; outputTokens: number }) => Promise<{ recorded: boolean; reason?: string }>;
  reserveServerSpend?: (opts: { route: string; model: string; estimatedInputTokens: number; estimatedOutputTokens: number }) => Promise<SpendReservation>;
  settleServerSpend?: (res: SpendReservation, opts: { route: string; model: string; inputTokens: number; outputTokens: number }) => Promise<{ settled: boolean; recorded?: boolean; reason?: string }>;
  releaseServerSpend?: (res: SpendReservation, opts?: { reason?: string }) => Promise<{ released: boolean; reason?: string }>;
  describeNotChecked: (check: { reason?: string }) => { code: string; message: string };
  isPaidRun: () => boolean;
  executeWithFallbackRetry?: (opts: Record<string, unknown>) => Promise<FallbackAttempt>;
};

// Resolved through engine-models so GATETEST_CHEAP_MODEL reaches this call
// site — it was a hardcoded literal, invisible to the override (KI #78).
const MODEL = CHEAP_MODEL;
const MAX_FILES = 8;
const MAX_FILE_CHARS = 30000;
const MAX_TOKENS = 4096;
const TIMEOUT_MS = 60000;
const SOURCE_EXT = /\.(ts|tsx|js|jsx)$/i;
const EXCLUDE = /(test|spec|\.d\.ts|node_modules|dist\/|build\/)/i;
const PRIORITY = /(api\/|lib\/|route|handler|service|auth|payment)/i;

interface Finding {
  file: string;
  severity: "critical" | "high" | "medium" | "low";
  issue: string;
  line?: number;
}

function selectFiles(fc: RepoFile[]): RepoFile[] {
  const candidates = fc.filter(
    (f) => SOURCE_EXT.test(f.path) && !EXCLUDE.test(f.path) && f.content.length <= MAX_FILE_CHARS,
  );
  const priority = candidates.filter((f) => PRIORITY.test(f.path));
  const rest = candidates
    .filter((f) => !PRIORITY.test(f.path))
    .sort((a, b) => b.content.length - a.content.length);
  const picked: RepoFile[] = [];
  const seen = new Set<string>();
  for (const f of [...priority, ...rest]) {
    if (picked.length >= MAX_FILES) break;
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    picked.push(f);
  }
  return picked;
}

type ApiResult = { status: number; body: string; data: Record<string, unknown> | null; skipReason?: string };
type ParsedApiResult = ApiResult;
type CallOpts = { meter: { check: () => Promise<{ allowed: boolean; reason?: string }> } | null; fetchImpl?: unknown; timeoutMs?: number };

const REVIEW_SYSTEM =
  "You are an expert code reviewer for production software. Find REAL bugs: logic errors, race conditions, missing null checks, incorrect async handling, security holes, data corruption risks, unbounded operations. Ignore style.";

async function callClaude(apiKey: string, prompt: string, model: string, opts: CallOpts): Promise<ApiResult> {
  const gw = await callModel({
    model, maxTokens: MAX_TOKENS, system: REVIEW_SYSTEM,
    messages: [{ role: "user", content: untrusted("ai_review_prompt", prompt) }],
    apiKey, keySource: "server", meter: opts.meter,
    fetchImpl: typeof opts.fetchImpl === "function" ? opts.fetchImpl : undefined,
    timeoutMs: typeof opts.timeoutMs === "number" ? opts.timeoutMs : TIMEOUT_MS,
  });
  if (!gw.ok) {
    if (gw.code === "PROVIDER_ERROR") return { status: gw.httpStatus ?? 0, body: gw.reason || "", data: null };
    if (gw.code === "INVALID_RESPONSE") return { status: 200, body: "", data: null };
    if (gw.code === "NETWORK_ERROR" || gw.code === "TIMEOUT") throw new Error(scrubError(gw.reason || gw.code, apiKey));
    return { status: 0, body: gw.reason || "", data: null, skipReason: `AI review not checked (${gw.code}): ${scrubError(gw.reason || gw.code, apiKey)}` };
  }
  if (gw.data && gw.data.error) {
    const rawErr = gw.data.error;
    const msg = typeof rawErr === "string" ? rawErr : String((rawErr as { message?: unknown; type?: unknown }).message || (rawErr as { type?: unknown }).type || "unknown");
    return { status: 0, body: scrubError(msg, apiKey), data: null, skipReason: `AI review not checked: ${scrubError(msg, apiKey)}` };
  }
  const data = gw.data && typeof gw.data === "object" ? gw.data : null;
  return { status: 200, body: data ? JSON.stringify(data) : "", data };
}

async function callWithRetry(apiKey: string, prompt: string, model: string, opts: CallOpts): Promise<ApiResult> {
  const delays = [1000, 2000];
  let last: ApiResult | null = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    last = await callClaude(apiKey, prompt, model, opts);
    if (last.status === 200 || last.skipReason) return last;
    const retryable = last.status === 429 || (last.status >= 500 && last.status < 600);
    if (!retryable || attempt === 2) return last;
    await new Promise((r) => setTimeout(r, delays[attempt]));
  }
  return last as ApiResult;
}

function extractJsonArray(text: string): Finding[] | null {
  let t = text.trim();
  if (t.startsWith("```")) {
    t = t.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  }
  try {
    const parsed = JSON.parse(t);
    if (!Array.isArray(parsed)) return null;
    return parsed as Finding[];
  } catch {
    return null;
  }
}

export const aiReview: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey || !apiKey.trim()) {
    return {
      checks: 0,
      issues: 0,
      details: [],
      skipped: "ANTHROPIC_API_KEY not set — AI review skipped",
    };
  }

  const files = selectFiles(ctx.fileContents);
  if (files.length === 0) {
    return { checks: 0, issues: 0, details: [], skipped: "No eligible source files for AI review" };
  }

  const prompt = buildAiReviewPrompt(files);
  const paid = isPaidRun();
  let reservation: SpendReservation | null = null;
  if (!paid) {
    reservation = typeof reserveServerSpend === "function"
      ? await reserveServerSpend({
          route: "scan-modules/ai",
          model: MODEL,
          estimatedInputTokens: Math.max(1, Math.ceil(prompt.length / 4)),
          estimatedOutputTokens: MAX_TOKENS,
        })
      : await checkServerSpend({});
    if (!reservation.allowed) {
      return { checks: 0, issues: 0, details: [], skipped: `AI review ${describeNotChecked(reservation).message}` };
    }
  }
  const releasePrimary = async (reason: string) => {
    if (reservation && reservation.reserved && typeof releaseServerSpend === "function") {
      const held = reservation;
      reservation = null;
      await releaseServerSpend(held, { reason });
    }
  };

  const ctxExt = ctx as unknown as { tier?: unknown; _fetchImpl?: unknown; _timeoutMs?: unknown; _meter?: { check: () => Promise<{ allowed: boolean; reason?: string }> } | null };
  const gatewayMeter = ctxExt._meter !== undefined
    ? ctxExt._meter
    : { check: async () => (paid || (reservation && reservation.allowed) ? { allowed: true } : { allowed: false, reason: "server-key spend reservation required" }) };
  let attempt: FallbackAttempt;
  const runWithFallback = typeof executeWithFallbackRetry === "function"
    ? executeWithFallbackRetry
    : (opts: Record<string, unknown>) => callWithRefusalFallback({ ...opts, checkBudget: () => (paid ? { allowed: true } : checkServerSpend({})) });
  try {
    attempt = await runWithFallback({
      primaryModel: MODEL,
      fallbackModel: FALLBACK_MODEL,
      route: "scan-modules/ai",
      tier: typeof ctxExt.tier === "string" ? ctxExt.tier : "full",
      prompt,
      maxOutputTokens: MAX_TOKENS,
      atomicReserve: typeof reserveServerSpend === "function",
      invoke: async (chosenModel: string) => callWithRetry(apiKey, prompt, chosenModel, {
        meter: gatewayMeter,
        fetchImpl: ctxExt._fetchImpl,
        timeoutMs: typeof ctxExt._timeoutMs === "number" ? ctxExt._timeoutMs : undefined,
      }),
    });
  } catch (err) {
    await releasePrimary("network-error");
    console.error("[scan-modules/ai] network error:", scrubError(err instanceof Error ? err.message : String(err), apiKey));
    return { checks: 1, issues: 1, details: ["AI review network error"] };
  }

  const result = attempt.response;
  if (!result) {
    await releasePrimary("empty-response");
    return { checks: 1, issues: 1, details: ["AI review response parse failed"] };
  }
  if (result.skipReason) {
    await releasePrimary("gateway-not-checked");
    return { checks: 0, issues: 0, details: [], skipped: result.skipReason };
  }
  if (attempt.fallbackBlocked) {
    await releasePrimary("fallback-blocked");
    return { checks: 0, issues: 0, details: [], skipped: `AI review fallback ${describeNotChecked({ reason: attempt.fallbackBlockedReason || undefined }).message}` };
  }
  if (attempt.fallbackRefused) {
    await releasePrimary("fallback-refused");
    return { checks: 0, issues: 0, details: [], skipped: "AI review not checked: primary and fallback models refused" };
  }

  if (result.status !== 200) {
    const classified = classifyAnthropicError(result.status, result.body);
    await releasePrimary(`http-${result.status}:${classified.kind}`);
    return {
      checks: 0,
      issues: 0,
      details: [],
      skipped: `AI review not checked (${classified.kind}, HTTP ${result.status}): ${formatAnthropicError(classified)}`,
    };
  }

  let textOut: string;
  let costUsd = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  const usedModel = attempt.model || MODEL;
  try {
    const parsed = result.data ?? (JSON.parse(result.body) as Record<string, unknown>);
    const usage = parsed?.usage as { input_tokens?: number; output_tokens?: number } | undefined;
    if (usage && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number") {
      const rate = priceFor(usedModel);
      tokensIn = usage.input_tokens;
      tokensOut = usage.output_tokens;
      costUsd = (tokensIn / 1_000_000) * rate.input + (tokensOut / 1_000_000) * rate.output;
      if (!paid && !attempt.retried) {
        if (reservation && typeof settleServerSpend === "function") {
          const held = reservation;
          reservation = null;
          await settleServerSpend(held, { route: "scan-modules/ai", model: usedModel, inputTokens: tokensIn, outputTokens: tokensOut });
        } else {
          await recordServerSpend({ route: "scan-modules/ai", model: usedModel, inputTokens: tokensIn, outputTokens: tokensOut });
        }
      } else if (attempt.retried) {
        await releasePrimary("fallback-settled");
      }
    } else {
      await releasePrimary("usage-missing");
    }
    const content = parsed?.content as Array<{ text?: string }> | undefined;
    if (!Array.isArray(content) || content.length === 0 || typeof content[0]?.text !== "string") {
      return { checks: 1, issues: 1, details: ["AI review response parse failed"], costUsd, tokensIn, tokensOut };
    }
    textOut = content[0].text;
  } catch {
    await releasePrimary("parse-failed");
    return { checks: 1, issues: 1, details: ["AI review response parse failed"] };
  }

  const findings = extractJsonArray(textOut);
  if (!findings) {
    return { checks: 1, issues: 1, details: ["AI review response parse failed"], costUsd, tokensIn, tokensOut };
  }

  // A finding's text is shown to the customer: one that quotes a credential
  // shape or echoes our instructions keeps its file and severity, loses the text.
  const WITHHELD = "(finding text withheld: it contained what looks like a credential or echoed internal text)";
  const details = findings.map((f) => {
    const issueText = screenGeneratedArtifact("", String(f.issue)).ok ? String(f.issue) : WITHHELD;
    return `${f.file}: [${f.severity}] ${issueText}${typeof f.line === "number" ? ` (line ${f.line})` : ""}`;
  });
  return { checks: files.length, issues: findings.length, details, costUsd, tokensIn, tokensOut };
};
