/**
 * Manual Fix Guidance Generator — for issues that can't be auto-fixed.
 *
 * POST /api/scan/guidance
 * Body: { issues: [{ module, detail }] }
 *
 * Returns step-by-step guidance for each issue: what it means, why it matters,
 * and exact commands/code to fix it. Uses Claude to generate human guidance
 * when the issue doesn't match a known pattern.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { dbLimiter } from "@/app/lib/db-rate-limit";
const _guidanceLimiter = dbLimiter({ namespace: "scan-guidance", preset: "scanFix", failMode: "closed" });
import { isAdminRequestSameOriginAsync } from "@/app/lib/admin-auth-origin";
import { CUSTOMER_COOKIE_NAME } from "@/app/lib/customer-session";
import { accountFromToken } from "@/app/lib/verified-account";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "@/app/lib/db";
import { classifyAnthropicError, formatAnthropicError } from "@/app/lib/anthropic-error";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyMcpFixEntitlement } = require("@/app/lib/mcp-fix-entitlement") as {
  verifyMcpFixEntitlement: (deps: {
    headers: Headers;
    sql: unknown;
    findByApiKey: (sql: unknown, key: string) => Promise<{ status?: string; customerEmail?: string | null; stripeSubscriptionId?: string | null } | null>;
  }) => Promise<{ state: "none" } | { state: "active"; customerEmail: string | null; subscriptionId: string | null } | { state: "inactive" } | { state: "not_checked"; reason: string }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { findByApiKey } = require("@/app/lib/mcp-subscription-store") as {
  findByApiKey: (sql: unknown, key: string) => Promise<{ status?: string; customerEmail?: string | null; stripeSubscriptionId?: string | null } | null>;
};

// Resolved through engine-models so GATETEST_CHEAP_MODEL reaches this
// route — it was an inline literal, invisible to the override (KI #78).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CHEAP_MODEL } = require("@/app/lib/engine-models") as { CHEAP_MODEL: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { callModel, untrusted } = require("../../../../../src/core/ai-gateway") as {
  callModel: (opts: Record<string, unknown>) => Promise<{ ok: boolean; status: string; code?: string; httpStatus?: number; reason?: string; data?: Record<string, unknown>; text?: string }>;
  untrusted: (label: string, value: unknown) => unknown;
};

// Usage Doctrine Meter 3 (CLAUDE.md, Craig 2026-09-16) — guidance runs on OUR
// Anthropic key with no per-request payment. One daily ceiling shared by
// every automatic caller; see website/app/lib/server-spend-guard.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkServerSpend, recordServerSpend } = require("@/app/lib/server-spend-guard") as {
  checkServerSpend: (opts: { sql?: unknown; now?: Date }) => Promise<{ allowed: boolean; spentMicros: number; ceilingMicros: number | null; reason: string }>;
  recordServerSpend: (opts: { sql?: unknown; route: string; model: string; inputTokens: number; outputTokens: number; now?: Date; isCustomerKey?: boolean }) => Promise<{ recorded: boolean; reason?: string }>;
};

// Input bounds (issue count, field lengths, AI calls per request) — one
// definition, node-tested in tests/scan-public-routes.test.js.
const { cleanGuidanceIssues, MAX_AI_ISSUES } = require("@/app/lib/guidance-input") as {
  cleanGuidanceIssues: (raw: unknown) => IssueInput[];
  MAX_AI_ISSUES: number;
};

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
// 1 MiB wire cap: accommodates raw failed-module issue lists before cleanGuidanceIssues truncation.
const MAX_BODY_BYTES = 1024 * 1024;
const SPEND_REFUSAL: Readonly<Record<string, { error: string; code: string }>> = Object.assign(Object.create(null), {
  "daily-budget-reached": { error: "AI assistance is paused for today: daily budget reached", code: "ai_budget_paused" },
  "ceiling-unset": { error: "AI assistance is unavailable: daily spend ceiling is not configured", code: "server_error" },
  misconfigured: { error: "AI assistance is unavailable: daily spend ceiling is misconfigured", code: "server_error" },
  "ledger-unavailable": { error: "AI assistance is temporarily unavailable: daily spend check could not be read", code: "database_unavailable" },
});

interface IssueInput {
  module: string;
  detail: string;
}

interface Guidance {
  module: string;
  detail: string;
  title: string;
  why: string;
  steps: string[];
  commands?: string[];
  providerError?: { kind: string; status: number; message: string };
}

// Known patterns — instant guidance without calling Claude.
const PATTERNS: Array<{
  match: RegExp;
  gen: (m: RegExpMatchArray, issue: IssueInput) => Guidance;
}> = [
  {
    match: /missing\s+license/i,
    gen: (_, i) => ({
      module: i.module,
      detail: i.detail,
      title: "Add a LICENSE file",
      why: "Without a LICENSE, your code is legally 'all rights reserved' by default — nobody can legally use it.",
      steps: [
        "Decide on a license (MIT is most permissive, Apache 2.0 adds patent protection, GPL requires derivatives to be open source)",
        "Create a LICENSE file in the repo root",
        "Copy the license text from choosealicense.com",
        "Add the current year and your/company name",
      ],
      commands: [`curl -o LICENSE https://raw.githubusercontent.com/licenses/license-templates/master/templates/mit.txt`],
    }),
  },
  {
    match: /dependency.*(vulnerab|advisory|cve)/i,
    gen: (_, i) => ({
      module: i.module,
      detail: i.detail,
      title: "Patch vulnerable dependency",
      why: "A dependency you use has a known security vulnerability. Attackers can exploit this.",
      steps: [
        "Run `npm audit` to see the full list of vulnerabilities",
        "Run `npm audit fix` to auto-patch what can be fixed safely",
        "For breaking changes, run `npm audit fix --force` (test afterwards)",
        "If a transitive dep can't be updated, use npm overrides in package.json",
      ],
      commands: ["npm audit", "npm audit fix", "npm audit fix --force"],
    }),
  },
  {
    match: /typescript.*error/i,
    gen: (_, i) => ({
      module: i.module,
      detail: i.detail,
      title: "Fix TypeScript errors",
      why: "TypeScript errors mean the code doesn't compile. It will crash at runtime.",
      steps: [
        "Run `tsc --noEmit` to see every error at once",
        "Fix errors starting from 'Cannot find module' types first (usually missing @types packages)",
        "Then fix 'does not exist on type' errors (usually wrong property names)",
        "Finally fix 'is not assignable' errors (type mismatches)",
      ],
      commands: ["npx tsc --noEmit", "npm install --save-dev @types/node"],
    }),
  },
  {
    match: /(failing|broken)\s+tests?/i,
    gen: (_, i) => ({
      module: i.module,
      detail: i.detail,
      title: "Fix failing tests",
      why: "Failing tests indicate code that doesn't behave as expected. CI will block deploys.",
      steps: [
        "Run the test suite with full output: `npm test -- --verbose`",
        "Start with the first failing test — often fixing one fixes many",
        "Check if the test is actually testing current behaviour (tests can be stale)",
        "If behaviour intentionally changed, update the test; if not, fix the code",
      ],
      commands: ["npm test -- --verbose", "npx vitest --reporter=verbose"],
    }),
  },
  {
    match: /no.?\b(readme|changelog|contributing)/i,
    gen: (match, i) => ({
      module: i.module,
      detail: i.detail,
      title: `Create ${match[1].toUpperCase()}.md`,
      why: `A ${match[1]} file is expected in every serious project. GitHub/npm display it prominently.`,
      steps: [
        `Create ${match[1].toUpperCase()}.md in the repo root`,
        "Include project purpose, installation, usage examples",
        "Commit to main and push",
      ],
    }),
  },
  {
    match: /no.?tests/i,
    gen: (_, i) => ({
      module: i.module,
      detail: i.detail,
      title: "Add a test suite",
      why: "Without tests, every change risks breaking something. No CI signal.",
      steps: [
        "Install a test runner: `npm install --save-dev vitest` (fastest) or jest",
        "Create a `tests/` or `__tests__/` directory",
        "Write at least one smoke test per module",
        "Add a `test` script to package.json: `\"test\": \"vitest\"`",
      ],
      commands: ["npm install --save-dev vitest", "npx vitest init"],
    }),
  },
  {
    match: /no.?ci|missing\s+(github\s+actions|workflow)/i,
    gen: (_, i) => ({
      module: i.module,
      detail: i.detail,
      title: "Set up CI/CD",
      why: "Without CI, broken code can reach main. Regressions aren't caught.",
      steps: [
        "Create `.github/workflows/ci.yml`",
        "Run install, build, test, and lint on every push + PR",
        "Add `gatetest --suite full` as a step for comprehensive checks",
        "Enable required status checks on main in repo settings",
      ],
    }),
  },
  {
    match: /unpinn?ed|latest\s+tag/i,
    gen: (_, i) => ({
      module: i.module,
      detail: i.detail,
      title: "Pin dependency versions",
      why: "Unpinned dependencies mean your build can break spontaneously when a transitive dep releases.",
      steps: [
        "Replace `^1.2.3` with exact `1.2.3` in package.json for critical deps",
        "Commit the `package-lock.json` — this is your real pin",
        "For Docker images, use digests (`image@sha256:...`) not `:latest`",
      ],
      commands: ["npm install --save-exact <package>"],
    }),
  },
];

// The reply's commands pass the security-regression screen as a script (engine shell modules plus the
// environment-send check) and its title, why and steps pass the fenced, inline and indented code screen; any
// refusal, or a screen that could not run, withholds the whole reply (KI 238 item 4). Not covered: a read
// sent by a later command, and commands in languages other than shell, node/python/ruby/perl/php one-liners.
const guidanceSecurityScreen = require("@/app/lib/fix-security-regression") as {
  guidanceReplyOk: (parsed: unknown) => Promise<boolean>;
};
const { buildGuidancePrompt, screenGeneratedArtifact } = require("@/app/lib/fix-path-screening") as {
  buildGuidancePrompt: (i: { module: string; detail: string }) => string;
  screenGeneratedArtifact: (original: string, generated: string) => { ok: boolean };
};

interface GuidanceResult {
  guidance: Guidance;
  aiGenerated: boolean;
}

async function generateGuidanceForIssue(
  issue: IssueInput,
  onUsage?: (u: { inputTokens: number; outputTokens: number }) => void,
  isAdmin = false
): Promise<GuidanceResult> {
  const apiKey = (process.env.ANTHROPIC_API_KEY || ANTHROPIC_API_KEY).trim();
  if (!apiKey) {
    return {
      aiGenerated: false,
      guidance: {
        module: issue.module,
        detail: issue.detail,
        title: "Manual review required",
        why: "AI guidance not configured on this server.",
        steps: ["Review the issue detail and fix manually."],
      },
    };
  }

  const prompt = buildGuidancePrompt(issue);

  try {
    const gw = await callModel({
      model: CHEAP_MODEL,
      maxTokens: 1024,
      messages: [{ role: "user", content: untrusted("guidance_issue", prompt) }],
      apiKey,
      keySource: "server",
      meter: { check: () => checkServerSpend({}) },
    });

    if (!gw.ok) {
      if (gw.code !== "PROVIDER_ERROR") throw new Error(gw.reason || gw.code || "AI gateway error");
      const status = gw.httpStatus ?? 0;
      const classified = classifyAnthropicError(status, gw.reason || "");
      const formatted = formatAnthropicError(classified);
      console.error("[scan/guidance] upstream AI error", classified.kind, classified.status, formatted);
      if (!isAdmin) {
        return {
          aiGenerated: false,
          guidance: {
            module: issue.module,
            detail: issue.detail,
            title: "AI guidance unavailable",
            why: "Automated remediation guidance is temporarily unavailable right now. The finding above is still valid and can be resolved using the rule details.",
            steps: [
              "Review the finding location and severity above.",
              "Retry guidance in a few moments if needed.",
            ],
          },
        };
      }
      return {
        aiGenerated: false,
        guidance: {
          module: issue.module,
          detail: issue.detail,
          title: "AI guidance unavailable",
          why: formatted,
          steps: [
            ...(classified.action ? [classified.action] : []),
            "Investigate the issue manually in the meantime.",
          ],
          providerError: { kind: classified.kind, status: classified.status, message: formatted },
        },
      };
    }

    const resData = (gw.data || {}) as Record<string, unknown>;
    if (resData.error) throw new Error("Provider returned error payload");
    const usage = resData.usage as { input_tokens?: number; output_tokens?: number } | undefined;
    if (onUsage) onUsage({ inputTokens: usage?.input_tokens || 0, outputTokens: usage?.output_tokens || 0 });

    const text = gw.text || "";
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error("No JSON in response");
    const parsed = JSON.parse(jsonMatch[0]);
    // The reply is shown to a user: a credential shape or an echo of our
    // instructions withholds it (fallback below), never reaches the page.
    if (!screenGeneratedArtifact(issue.detail, jsonMatch[0]).ok) throw new Error("guidance withheld");

    if (!(await guidanceSecurityScreen.guidanceReplyOk(parsed))) throw new Error("guidance withheld");
    return {
      aiGenerated: true,
      guidance: {
        module: issue.module,
        detail: issue.detail,
        title: parsed.title || "Review this issue",
        why: parsed.why || issue.detail,
        steps: Array.isArray(parsed.steps) ? parsed.steps : [],
        commands: Array.isArray(parsed.commands) ? parsed.commands : undefined,
      },
    };
  } catch {
    return {
      aiGenerated: false,
      guidance: {
        module: issue.module,
        detail: issue.detail,
        title: "Review this issue",
        why: issue.detail,
        steps: ["Investigate the issue manually.", "Check the module documentation for context."],
      },
    };
  }
}

// Auth gate: require an authenticated admin session, a verified signed-in
// customer session, or an active hosted MCP subscription bearer key before
// invoking model spend on the platform key.
export async function POST(req: NextRequest) {
  let isAdmin = false;
  let authorized = false;
  try {
    isAdmin = await isAdminRequestSameOriginAsync(req);
    authorized = isAdmin;
  } catch {
    isAdmin = false;
    authorized = false;
  }
  if (!authorized) {
    const secret = process.env.SESSION_SECRET || "";
    const customerCookie = req.cookies?.get?.(CUSTOMER_COOKIE_NAME)?.value;
    const account = accountFromToken(customerCookie, secret);
    if (account.state === "verified" && csrfOk(req)) {
      authorized = true;
    }
  }
  if (!authorized) {
    let sql: unknown = null;
    try { sql = getDb(); } catch { sql = null; }
    const mcp = await verifyMcpFixEntitlement({ headers: req.headers, sql, findByApiKey });
    if (mcp.state === "active") {
      authorized = true;
    } else if (mcp.state === "inactive") {
      return NextResponse.json({ error: "Active subscription required", code: "mcp_subscription_inactive" }, { status: 402 });
    } else if (mcp.state === "not_checked") {
      return NextResponse.json({ error: "Subscription verification unavailable", code: "mcp_subscription_unverified" }, { status: 503 });
    }
  }
  if (!authorized) {
    return NextResponse.json({ error: "Authentication required", code: "scan_auth_invalid" }, { status: 401 });
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    const tooLarge = read.status === 413;
    return NextResponse.json(
      { error: tooLarge ? "Request body too large" : "Invalid request", code: tooLarge ? "payload_too_large" : "invalid_request" },
      { status: read.status },
    );
  }
  const body = read.body as { issues?: unknown };

  const issues = cleanGuidanceIssues(body && typeof body === "object" ? body.issues : undefined);
  if (issues.length === 0) return NextResponse.json({ guidance: [] });

  // Up to 20 Claude calls per request on OUR key with no limiter was free
  // AI spend for anyone (2026-08-18 audit).
  const rl = await _guidanceLimiter.guard(req);
  if (!rl.allowed) {
    return NextResponse.json(rl.body || { error: "Too many requests — try again in a minute" }, { status: rl.status || 429, headers: rl.headers });
  }

  // First pass: match known patterns instantly (no API call)
  const guidance: Guidance[] = [];
  const unmatched: IssueInput[] = [];

  for (const issue of issues) {
    let matched = false;
    for (const pattern of PATTERNS) {
      const m = issue.detail.match(pattern.match);
      if (m) {
        guidance.push(pattern.gen(m, issue));
        matched = true;
        break;
      }
    }
    if (!matched) unmatched.push(issue);
  }

  const matchedPatterns = guidance.length;

  // Second pass: Claude for the rest (parallel, capped). Gated by the daily
  // server-key spend ceiling (Usage Doctrine Meter 3) — only when there's
  // actually an AI call to make; the pattern-matched issues above are free.
  let claudeResults: PromiseSettledResult<GuidanceResult>[] = [];
  if (unmatched.length > 0) {
    const spendCheck = await checkServerSpend({});
    if (!spendCheck.allowed) {
      const refusal = SPEND_REFUSAL[spendCheck.reason] || { error: "AI assistance is temporarily unavailable: daily spend check could not be verified", code: "server_error" };
      return NextResponse.json({ ...refusal, reason: spendCheck.reason }, { status: 503 });
    }

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    const onUsage = (u: { inputTokens: number; outputTokens: number }) => {
      totalInputTokens += u.inputTokens;
      totalOutputTokens += u.outputTokens;
    };

    const askClaudeGuidance = (issue: IssueInput, cb?: (u: { inputTokens: number; outputTokens: number }) => void) =>
      generateGuidanceForIssue(issue, cb, isAdmin);
    claudeResults = await Promise.allSettled(
      unmatched.slice(0, MAX_AI_ISSUES).map((issue) => askClaudeGuidance(issue, onUsage)) // cap to control cost
    );

    if (totalInputTokens > 0 || totalOutputTokens > 0) {
      await recordServerSpend({
        route: "/api/scan/guidance",
        model: CHEAP_MODEL,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
      });
    }
  }

  let aiGenerated = 0;
  for (const r of claudeResults) {
    if (r.status === "fulfilled") {
      guidance.push(r.value.guidance);
      if (r.value.aiGenerated) aiGenerated += 1;
    }
  }

  return NextResponse.json({
    total: issues.length,
    matchedPatterns,
    aiGenerated,
    guidance,
  });
}
