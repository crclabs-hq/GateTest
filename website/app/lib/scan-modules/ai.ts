/**
 * AI code review module — flagship, calls Claude API for real bug discovery.
 *
 * Honest skip when ANTHROPIC_API_KEY is absent. Never fake-passes.
 */

import https from "https";
import type { ModuleRunner, ModuleContext, ModuleOutput, RepoFile } from "./types";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { priceFor } = require("../budget-tracker");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CHEAP_MODEL } = require("../engine-models") as { CHEAP_MODEL: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { wrapUntrusted, ANTI_INJECTION_PREAMBLE } = require("../prompt-injection-guard") as { wrapUntrusted: (label: string, content: string) => string; ANTI_INJECTION_PREAMBLE: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { endpoint: anthropicEndpoint, apiPath: anthropicApiPath, apiVersion: anthropicVersion } = require("../anthropic-config") as { endpoint: () => { hostname: string; port: number }; apiPath: (r?: string) => string; apiVersion: () => string };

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
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkServerSpend, recordServerSpend, describeNotChecked, isPaidRun } = require("../server-spend-guard") as {
  checkServerSpend: (opts: { sql?: unknown; now?: Date }) => Promise<{ allowed: boolean; reason: string }>;
  recordServerSpend: (opts: { route: string; model: string; inputTokens: number; outputTokens: number }) => Promise<{ recorded: boolean; reason?: string }>;
  describeNotChecked: (check: { reason?: string }) => { code: string; message: string };
  isPaidRun: () => boolean;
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

function buildPrompt(files: RepoFile[]): string {
  // Repository paths and contents are customer-controlled: wrapped, never bare.
  const blocks = files.map((f) => `====== FILE ======\n${wrapUntrusted("file-path", f.path)}\n${wrapUntrusted("file-content", f.content)}`).join("\n\n");
  return `${ANTI_INJECTION_PREAMBLE}\n${blocks}\n\nReturn findings as a JSON array. Each finding: { file: string, severity: 'critical'|'high'|'medium'|'low', issue: string, line?: number }. Return [] if no real bugs. Output ONLY the JSON array, nothing else.`;
}

interface ApiResult {
  status: number;
  body: string;
}

function callClaude(apiKey: string, prompt: string): Promise<ApiResult> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      system:
        "You are an expert code reviewer for production software. Find REAL bugs: logic errors, race conditions, missing null checks, incorrect async handling, security holes, data corruption risks, unbounded operations. Ignore style.",
      messages: [{ role: "user", content: prompt }],
    });
    const req = https.request(
      {
        host: anthropicEndpoint().hostname,

        port: anthropicEndpoint().port,

        path: anthropicApiPath("/v1/messages"),
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "anthropic-version": anthropicVersion(),
          "x-api-key": apiKey,
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.setTimeout(TIMEOUT_MS, () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

async function callWithRetry(apiKey: string, prompt: string): Promise<ApiResult> {
  const delays = [1000, 2000];
  let last: ApiResult | null = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    last = await callClaude(apiKey, prompt);
    if (last.status === 200) return last;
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
  if (!apiKey) {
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

  const paid = isPaidRun();
  if (!paid) {
    const spendCheck = await checkServerSpend({});
    if (!spendCheck.allowed) {
      return { checks: 0, issues: 0, details: [], skipped: `AI review ${describeNotChecked(spendCheck).message}` };
    }
  }

  const prompt = buildPrompt(files);

  let result: ApiResult;
  try {
    result = await callWithRetry(apiKey, prompt);
  } catch (err) {
    console.error("[scan-modules/ai] network error:", err instanceof Error ? err.message : String(err));
    return { checks: 1, issues: 1, details: ["AI review network error"] };
  }

  if (result.status !== 200) {
    return { checks: 1, issues: 1, details: [`AI review failed: status ${result.status}`] };
  }

  let textOut: string;
  let costUsd = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  try {
    const parsed = JSON.parse(result.body);
    const usage = parsed?.usage;
    if (usage && typeof usage.input_tokens === "number" && typeof usage.output_tokens === "number") {
      const rate = priceFor(MODEL);
      tokensIn = usage.input_tokens;
      tokensOut = usage.output_tokens;
      costUsd = (tokensIn / 1_000_000) * rate.input + (tokensOut / 1_000_000) * rate.output;
      if (!paid) await recordServerSpend({ route: "scan-modules/ai", model: MODEL, inputTokens: tokensIn, outputTokens: tokensOut });
    }
    const content = parsed?.content;
    if (!Array.isArray(content) || content.length === 0 || typeof content[0]?.text !== "string") {
      return { checks: 1, issues: 1, details: ["AI review response parse failed"], costUsd, tokensIn, tokensOut };
    }
    textOut = content[0].text;
  } catch {
    return { checks: 1, issues: 1, details: ["AI review response parse failed"] };
  }

  const findings = extractJsonArray(textOut);
  if (!findings) {
    return { checks: 1, issues: 1, details: ["AI review response parse failed"], costUsd, tokensIn, tokensOut };
  }

  const details = findings.map(
    (f) => `${f.file}: [${f.severity}] ${f.issue}${typeof f.line === "number" ? ` (line ${f.line})` : ""}`,
  );
  return { checks: files.length, issues: findings.length, details, costUsd, tokensIn, tokensOut };
};
