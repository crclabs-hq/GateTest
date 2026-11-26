/**
 * Public Scan API v1 — external platforms call this directly.
 *
 * POST /api/v1/scan
 *   Auth:     Authorization: Bearer gt_live_...   (or X-API-Key header)
 *   Headers:  Idempotency-Key: <unique-string>    (optional, 24h dedupe)
 *
 *   Mode A — GitHub repo:
 *     Body:   { repo_url: string, tier: "quick" | "full" }
 *
 *   Mode B — Direct file upload (no GitHub required):
 *     Body:   { files: [{ path: string, content: string }], tier: "quick" | "full", project?: string }
 *
 *   Returns:  { status, modules[], totalIssues, totalModules, duration, ... }
 */

import { isPlainObject } from "@/app/lib/json-body";
import { NextRequest, NextResponse } from "next/server";
import {
  authenticateApiKey,
  checkRateLimit,
  findIdempotentCall,
  recordApiCall,
} from "@/app/lib/api-key";
import { runScan, runScanDirect } from "@/app/lib/scan-executor";
import { notifyScanComplete } from "@/app/lib/slack-notifier";
import { siteUrl } from "@/app/lib/site-url";
import { customerReason } from "@/app/lib/not-checked-copy";
import { customerModules } from "@/app/lib/customer-scan-payload";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withPaidRun } = require("@/app/lib/server-spend-guard") as {
  withPaidRun: <T>(paid: boolean, fn: () => Promise<T>) => Promise<T>;
};

const { partialSummaryOf, checkedOf } = require("@/app/lib/gate-verdict") as {
  partialSummaryOf: (r: unknown) => Record<string, unknown> | null;
  checkedOf: (r: unknown) => "full" | "partial" | "not_checked";
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseHostedRepoUrl } = require("@/app/lib/repo-url") as {
  parseHostedRepoUrl: (raw: unknown) => { host: string; owner: string; repo: string } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withoutServerCredential } = require("@/app/lib/host-credential") as {
  withoutServerCredential: <T>(host: string, supplied: string, fn: () => Promise<T>) => Promise<T>;
};

const ALLOWED_TIERS =new Set(["quick", "full", "smart"]);

function problem(status: number, error: string, extra?: Record<string, unknown>) {
  return NextResponse.json({ error, ...extra }, { status });
}

export async function POST(req: NextRequest) {
  const started = Date.now();

  // ── 1. Authenticate ───────────────────────────────
  const auth = await authenticateApiKey(req);
  if (!auth.ok) return problem(auth.status, auth.error);
  const key = auth.key;

  // ── 2. Parse body ────────────────────────────────
  let body: {
    repo_url?: string;
    repoUrl?: string;
    files?: Array<{ path: string; content: string }>;
    project?: string;
    tier?: string;
    slack_webhook?: string;
    webhook_url?: string;
  };
  try {
    body = await req.json();
  } catch {
    await recordApiCall({ apiKeyId: key.id, statusCode: 400, durationMs: Date.now() - started });
    return problem(400, "Invalid JSON body");
  }
  // `null`, an array or a primitive parses fine and then `body.repo_url` throws: refuse it as a 400.
  if (!isPlainObject(body)) {
    await recordApiCall({ apiKeyId: key.id, statusCode: 400, durationMs: Date.now() - started });
    return problem(400, "Invalid JSON body");
  }

  const repoUrl      = (body.repo_url || body.repoUrl || "").trim();
  const directFiles  = body.files;
  const project      = (body.project || "").trim();
  const tier         = (body.tier || "quick").trim();
  const slackWebhook = (body.slack_webhook || body.webhook_url || process.env.SLACK_WEBHOOK_URL || "").trim();
  const isDirectMode = Array.isArray(directFiles) && directFiles.length > 0;

  if (!repoUrl && !isDirectMode) {
    await recordApiCall({ apiKeyId: key.id, statusCode: 400, durationMs: Date.now() - started });
    return problem(400, "Provide either repo_url (GitHub) or files[] (direct upload)");
  }
  const parsedRepo = repoUrl && !isDirectMode ? parseHostedRepoUrl(repoUrl) : null;
  if (repoUrl && !isDirectMode && (!parsedRepo || parsedRepo.host !== "github")) {
    await recordApiCall({ apiKeyId: key.id, repoUrl, statusCode: 400, durationMs: Date.now() - started });
    return problem(400, "repo_url must be a github.com URL");
  }
  if (isDirectMode) {
    const MAX_DIRECT_FILES = 100;
    const MAX_FILE_SIZE = 500 * 1024;
    if (directFiles.length > MAX_DIRECT_FILES) {
      await recordApiCall({ apiKeyId: key.id, statusCode: 400, durationMs: Date.now() - started });
      return problem(400, `Too many files (max ${MAX_DIRECT_FILES})`);
    }
    for (const f of directFiles) {
      if (!f.path || typeof f.path !== "string") {
        await recordApiCall({ apiKeyId: key.id, statusCode: 400, durationMs: Date.now() - started });
        return problem(400, "Each file must have a path (string)");
      }
      if (typeof f.content !== "string") {
        await recordApiCall({ apiKeyId: key.id, statusCode: 400, durationMs: Date.now() - started });
        return problem(400, `File ${f.path}: content must be a string`);
      }
      if (f.content.length > MAX_FILE_SIZE) {
        await recordApiCall({ apiKeyId: key.id, statusCode: 400, durationMs: Date.now() - started });
        return problem(400, `File ${f.path}: exceeds ${MAX_FILE_SIZE} byte limit`);
      }
    }
  }
  if (!ALLOWED_TIERS.has(tier)) {
    await recordApiCall({ apiKeyId: key.id, repoUrl: repoUrl || project, tier, statusCode: 400, durationMs: Date.now() - started });
    return problem(400, `tier must be one of: ${[...ALLOWED_TIERS].join(", ")} — "smart" selects the 15-25 most relevant modules automatically based on git diff`);
  }

  const scanLabel = isDirectMode ? (project || "direct-upload") : repoUrl;

  // ── 3. Tier entitlement check ────────────────────
  if (key.tier_allowed === "quick" && tier === "full") {
    await recordApiCall({ apiKeyId: key.id, repoUrl: scanLabel, tier, statusCode: 403, durationMs: Date.now() - started });
    return problem(403, "Your API key is not entitled to tier=full. Contact support to upgrade.");
  }

  // ── 4. Idempotency replay ────────────────────────
  const idempotencyKey = req.headers.get("idempotency-key")?.trim() || undefined;
  if (idempotencyKey) {
    const prev = await findIdempotentCall(key.id, idempotencyKey);
    if (prev && prev.status_code >= 200 && prev.status_code < 300) {
      return NextResponse.json(
        {
          replayed: true,
          idempotency_key: idempotencyKey,
          previous_call_at: prev.created_at,
          repo_url: prev.repo_url,
          tier: prev.tier,
          totalIssues: prev.issues_found,
          // A replay stores only the envelope of the first call (api_calls has
          // no column for the verdict), so it cannot say whether that scan was
          // cut. It never says "full" for a scan it cannot vouch for: the third
          // state, with the reason, and the first response is the authority.
          checked: "not_checked",
          partial: null,
          note: "This call was already processed. Submit a different Idempotency-Key to rescan. The replay stores only the issue count of the first call: it does not say whether that scan was cut short by its time budget, so read checked and partial from the first response before treating totalIssues: 0 as a pass.",
        },
        { status: 200 }
      );
    }
  }

  // ── 5. Rate limit ────────────────────────────────
  const rate = await checkRateLimit(key);
  if (rate) {
    const res = problem(rate.status, rate.error, {
      rate_limit_per_hour: key.rate_limit_per_hour,
    });
    res.headers.set("Retry-After", "300");
    await recordApiCall({ apiKeyId: key.id, repoUrl: scanLabel, tier, statusCode: rate.status, durationMs: Date.now() - started, idempotencyKey });
    return res;
  }

  // ── 6. Run the scan ──────────────────────────────
  // Paid only when the key's own entitlement covers the full tier (the same
  // rule as /api/integrations/ai-generators): a key of tier full or all asking
  // for full. A free key never gets here with full (403 above); the first-party
  // admin tier is our own spend. Paid runs are not gated by, or booked on, the
  // daily server-key ceiling; every other run is (GT-3.3).
  const paid = tier === "full" && (key.tier_allowed === "full" || key.tier_allowed === "all");
  // Assigned inside the paid-run callback below; the catch returns before any read.
  let result!: Awaited<ReturnType<typeof runScan>>;
  try {
    await withPaidRun(paid, async () => {
      if (isDirectMode) {
        result = await runScanDirect(directFiles, tier, project || undefined);
      } else {
        await withoutServerCredential("github", "", async () => {
          result = await runScan(repoUrl, tier);
        });
      }
    });
  } catch (err) {
    console.error("[api/v1/scan] V1_SCAN_FAILED:", err instanceof Error ? err.message : String(err));
    await recordApiCall({ apiKeyId: key.id, repoUrl: scanLabel, tier, statusCode: 500, durationMs: Date.now() - started, idempotencyKey });
    return problem(500, "The scan did not complete. Try again; if it keeps failing, contact support.");
  }

  const statusCode = result.error ? 502 : 200;

  await recordApiCall({
    apiKeyId: key.id,
    repoUrl: scanLabel,
    tier,
    statusCode,
    issuesFound: result.totalIssues,
    durationMs: Date.now() - started,
    idempotencyKey,
  });

  const payload = {
    status: result.error ? "failed" : "complete",
    ...(isDirectMode ? { project: project || "direct-upload", mode: "direct" } : { repo_url: repoUrl }),
    tier,
    modules: customerModules(result.modules),
    totalModules: result.modules.length,
    completedModules: result.modules.length,
    totalIssues: result.totalIssues,
    duration: result.duration,
    authSource: result.authSource,
    error: result.error ? customerReason(result.error, undefined, "failed") : undefined,
    // The budget cut, with its one sentence (null for a full run) — so the
    // Slack notification below, and any API caller, can say "partial", never
    // "clean" (GT-F.15; the same field GET /api/v1/scans/:id returns).
    partial: partialSummaryOf(result),
    // "full" | "partial" | "not_checked", the same three states as
    // GET /api/v1/scans/:id: never "full" for a cut run, whatever the finding
    // count. Mode B (inline files) reports it too (GT-3.12).
    checked: checkedOf(result),
    engine: result.engine,
    key: {
      name: key.name,
      prefix: key.key_prefix,
    },
  };

  // Notify Slack asynchronously — never block the API response
  if (slackWebhook && !result.error) {
    void notifyScanComplete(payload, {
      webhookUrl: slackWebhook,
      scanUrl: repoUrl ? siteUrl(`/scan/status?repo=${encodeURIComponent(repoUrl)}`) : undefined,
    }).catch(() => { /* best-effort — slack errors never surface to the API caller */ });
  }

  return NextResponse.json(payload, { status: statusCode });
}

export async function GET() {
  return NextResponse.json({
    endpoint: "POST /api/v1/scan",
    auth: "Authorization: Bearer gt_live_... OR X-API-Key",
    modes: {
      github: {
        body: { repo_url: "https://github.com/owner/repo", tier: "quick | full" },
      },
      direct: {
        body: {
          files: [{ path: "src/index.ts", content: "..." }],
          tier: "quick | full",
          project: "my-project (optional label)",
        },
      },
    },
    docs: siteUrl("/docs/api"),
  });
}
