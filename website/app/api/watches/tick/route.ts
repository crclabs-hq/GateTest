/**
 * Watchdog Tick — runs every N minutes via Vercel Cron.
 *
 * GET /api/watches/tick
 *
 * Finds watches due for their next check, runs a scan, logs the result,
 * and (if auto_fix_enabled) attempts a heal. This is the engine that
 * makes GateTest continuously self-healing for every registered target.
 */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { getDb } from "../../../lib/db";
import { deriveAdminToken } from "../../../lib/admin-auth";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { SITE_URL } from "@/app/lib/site-url";
import { beat } from "@/app/lib/control/stores/heartbeats";
import {
  resolveRepoAuth,
  resolveBaseBranchSha,
  fetchBlob,
  fetchFileSha,
  createBranch,
  upsertFile,
  openPullRequest,
  gluecronWebBase,
  listWorkflowRuns,
  fetchWorkflowRunLogs,
} from "@/app/lib/gluecron-client";

// Resolved through engine-models so GATETEST_CHEAP_MODEL reaches this
// route — it was an inline literal, invisible to the override (KI #78).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CHEAP_MODEL } = require("@/app/lib/engine-models") as { CHEAP_MODEL: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { apiUrl: anthropicApiUrl, apiVersion: anthropicVersion } = require("@/app/lib/anthropic-config") as { apiUrl: (r?: string) => string; apiVersion: () => string };

// Usage Doctrine Meter 3 (CLAUDE.md, Craig 2026-09-16) — this tick fires
// automatically on a schedule, on OUR Anthropic key. One daily ceiling
// shared by every automatic caller; see website/app/lib/server-spend-guard.js.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { checkServerSpend, recordServerSpend, describeNotChecked, AUTOMATIC_CALLER_HEADER, WATCH_AUTO_FIX_CALLER } = require("@/app/lib/server-spend-guard") as {
  AUTOMATIC_CALLER_HEADER: string;
  WATCH_AUTO_FIX_CALLER: string;
  checkServerSpend: (opts: { sql?: unknown; now?: Date }) => Promise<{ allowed: boolean; spentMicros: number; ceilingMicros: number | null; reason: string }>;
  recordServerSpend: (opts: { sql?: unknown; route: string; model: string; inputTokens: number; outputTokens: number; now?: Date; isCustomerKey?: boolean }) => Promise<{ recorded: boolean; reason?: string }>;
  describeNotChecked: (check: { reason?: string }) => { code: string; message: string };
};

// Watchdog intelligence — anomaly detection + Claude diagnosis (pure JS, DI).
const { detectAnomalies, diagnoseWatchEvent } = require("@/app/lib/watchdog-intelligence") as {
  detectAnomalies: (opts: {
    history: Array<{ status: string; totalIssues: number; durationMs: number }>;
    current: { status: string; totalIssues: number; durationMs: number };
    previousStatus: string | null;
  }) => Array<{ kind: string; severity: string; detail: string }>;
  diagnoseWatchEvent: (opts: {
    watch: { target: string; target_type: string };
    scanResult: { status: string; totalIssues: number; modules?: Array<{ name: string; status: string; details?: string[] }> };
    anomalies: Array<{ kind: string; severity: string; detail: string }>;
    recentHistory: Array<{ status: string; totalIssues: number; durationMs: number }>;
    askClaude: (prompt: string) => Promise<string>;
  }) => Promise<{ ok: boolean; diagnosis: Record<string, string | null> | null; reason: string | null }>;
};

// Hard ceiling on Claude diagnoses per tick. The tick has a 60s budget
// and each diagnosis is bounded at 15s, so 2 keeps worst-case Claude
// time at 30s while the scans themselves use the rest.
const MAX_DIAGNOSES_PER_TICK = 2;

// Single-attempt, 15s-bounded Claude call. The watchdog must never let a
// slow Anthropic response starve the scan loop — a missed diagnosis is
// recoverable on the next tick, a blown function budget is not.
async function askClaudeBounded(prompt: string, onUsage?: (u: { inputTokens: number; outputTokens: number }) => void): Promise<string> {
  const apiKey = process.env.ANTHROPIC_API_KEY || "";
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(anthropicApiUrl(), {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": anthropicVersion(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: CHEAP_MODEL,
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`AI provider error ${res.status}`);
    const data = await res.json() as { content?: Array<{ type: string; text: string }>; usage?: { input_tokens?: number; output_tokens?: number } };
    if (onUsage) onUsage({ inputTokens: data.usage?.input_tokens || 0, outputTokens: data.usage?.output_tokens || 0 });
    return data.content?.[0]?.text || "";
  } finally {
    clearTimeout(timer);
  }
}

export const dynamic = "force-dynamic";
export const maxDuration = 60;

interface WatchRow {
  id: number;
  owner_login: string;
  target_type: string;
  target: string;
  interval_minutes: number;
  enabled: boolean;
  last_checked_at: string | null;
  last_status: string | null;
  last_issue_count: number | null;
  auto_fix_enabled: boolean;
}

/**
 * Authorise a scheduler tick. Bearer secret only.
 *
 * SECURITY FIX 2026-07-28 — this was an auth bypass, live and exploitable
 * on production. It previously returned true for any request carrying the
 * header `x-vercel-cron: 1`. That was safe on Vercel, where the platform
 * owns and strips that header. We left Vercel on 2026-07-14 and run on
 * Vapron, where nothing strips it — so it became a boolean password that
 * every client can set. Verified against live production:
 *
 *   curl https://gatetest.io/api/watches/tick                 -> 401
 *   curl -H 'x-vercel-cron: 1' https://gatetest.io/...        -> 200 + data
 *
 * The 200 ran the tick unauthenticated AND returned customer watch targets
 * and their health to the caller. Removed outright: we are Vapron-only, so
 * there is no legitimate sender. The inline kicks use a different header
 * (`x-vercel-cron-secret`) which carries the actual secret, not a boolean.
 *
 * The dev fallback also inverted dangerously: `NODE_ENV !== "production"`
 * authorises everything whenever NODE_ENV is simply UNSET, which is the
 * default on a bare Node process. It now requires an explicit
 * "development", so an unset value fails CLOSED.
 *
 * Comparison is timing-safe and the secret being unset is a hard deny —
 * never an open door.
 */
function authorizedTick(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET || "";
  const authHeader = req.headers.get("authorization") || "";
  const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";

  if (cronSecret && bearer) {
    const a = Buffer.from(bearer);
    const b = Buffer.from(cronSecret);
    if (a.length === b.length && timingSafeEqual(a, b)) return true;
  }

  // Explicitly development only. An unset NODE_ENV must NOT authorise.
  if (process.env.NODE_ENV === "development") return true;

  return false;
}

/**
 * The two callers that may run a tick, in order:
 *   1. the scheduler — `Authorization: Bearer $CRON_SECRET` (authorizedTick,
 *      unchanged above);
 *   2. the signed-in admin pressing "Run Tick Now" in the Watchdog tab —
 *      the one admin gate every /api/admin route uses (requireAdminRouteAsync),
 *      with the same-origin check on (`mutating: true`) because a tick
 *      spends scan and AI budget.
 * Before this the button sent only the admin cookie, got a 401 in
 * production, and reported "Tick complete: checked undefined watches".
 * Returns the refusal to send, or null to run the tick.
 */
async function tickRefusal(req: NextRequest): Promise<NextResponse | null> {
  if (authorizedTick(req)) return null;
  return await requireAdminRouteAsync(req, { mutating: true });
}

async function scanServer(target: string, baseUrl: string): Promise<ScanResult | null> {
  try {
    const adminToken = deriveAdminToken();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (adminToken) headers["x-admin-token"] = adminToken;
    const res = await fetch(`${baseUrl}/api/scan/server`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: target }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const issueCount = Number(data.totalIssues || 0);
    return {
      totalIssues: issueCount,
      status: issueCount === 0 ? "healthy" : issueCount > 5 ? "down" : "degraded",
      cut: false,
    };
  } catch {
    return null;
  }
}

interface ScanResult {
  totalIssues: number;
  status: string;
  // GT-3.12: the time budget cut this run short. Its totalIssues is a count
  // over the modules that ran, not a measurement of the target, so it is never
  // stored as the watch's last_issue_count (the next full run compares to it).
  cut: boolean;
  modules?: Array<{ name: string; status: string; details?: string[] }>;
}

// What a watch stores as last_issue_count after a run: this run's count, or on
// a cut run the previous one (null stays null) so the next full run compares
// against the last real measurement, not against a 0 the cut run never earned.
function keptIssueCount(result: ScanResult, previous: number | null): number | null {
  return result.cut ? previous : result.totalIssues;
}

async function scanRepo(target: string, baseUrl: string): Promise<ScanResult | null> {
  try {
    const repoUrl = `https://github.com/${target}`;
    const adminToken = deriveAdminToken();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (adminToken) headers["x-admin-token"] = adminToken;
    const res = await fetch(`${baseUrl}/api/scan/run`, {
      method: "POST",
      headers,
      // Use quick tier for scheduled health checks — fast (<15s), fits within
      // the 60s maxDuration, and avoids rate-limiting on automated scans.
      // Full-tier scans are available via the admin Watchdog "Scan & Fix" button.
      body: JSON.stringify({ repoUrl, tier: "quick" }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    // GT-3.12: a scan the time budget cut short that found nothing in the
    // modules that ran has not shown the target healthy: its status is
    // "unknown" (the state the watch panels already render for no verdict).
    const cutRun = data.checked === "partial" || data.checked === "not_checked";
    return {
      totalIssues: Number(data.totalIssues || 0),
      status: data.totalIssues === 0 ? (cutRun ? "unknown" : "healthy") : "degraded",
      cut: cutRun,
      modules: data.modules || [],
    };
  } catch {
    return null;
  }
}

// Freshness gate for the auto-fix path. Even though every scan is fresh,
// auto-fixing a repo that hasn't been pushed in months is almost always
// wrong — the operator forgot it was in the watch table, the files in the
// findings may have moved, and the patch lands as noise on a dead branch.
// Tick still RECORDS the scan, it just won't auto-fix.
const INACTIVE_PUSH_DAYS = 60;
async function repoIsActiveOnGitHub(fullName: string): Promise<boolean | null> {
  const token = process.env.GATETEST_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) return null; // Unknown — fall back to the existing behaviour.
  try {
    const res = await fetch(`https://api.github.com/repos/${fullName}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "GateTest-Watchdog/1.0",
      },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const meta = await res.json() as { pushed_at?: string };
    if (!meta?.pushed_at) return null;
    const ageDays = (Date.now() - new Date(meta.pushed_at).getTime()) / 86_400_000;
    return ageDays <= INACTIVE_PUSH_DAYS;
  } catch {
    return null;
  }
}

// Extract fixable {file, issue, module} triples from scan module details.
//
// Real-world detail strings come in many shapes — the legacy regex assumed
// the file path was at the START of the line, but our scanners emit:
//   "src/foo.ts:42: Missing return type"               ← file-first
//   "<sev>: src/foo.ts:42: Missing return type"        ← infra.ts
//   "hardcoded-url:localhost:src/foo.ts:62 ..."        ← module:rule prefix
//   "syntax:parens:apps/api/src/foo.ts"                ← module:rule, no msg
// The old regex matched ~0 of these in practice, so the watchdog auto-fix
// loop silently extracted nothing → never opened a fix PR.
//
// New approach: search ANYWHERE in the line for a path-shaped substring
// (one or more `/`-separated path segments ending in a 1-8 char file
// extension, optionally followed by `:line[:col]`). Take everything to
// the right of the match as the issue description.
function extractFixableIssues(modules: Array<{ name: string; status: string; details?: string[] }>): Array<{ file: string; issue: string; module: string }> {
  const issues: Array<{ file: string; issue: string; module: string }> = [];
  // Boundary requirement on the LEFT prevents matching "error:src/foo.ts"
  // as the whole thing (we want just `src/foo.ts`).
  const PATH_RE = /(?:^|[\s:(])((?:[\w@.+-]+\/)+[\w@.+-]+\.[A-Za-z0-9]{1,8}|[\w@.+-]+\.[A-Za-z0-9]{1,8})(?::(\d+))?(?::(\d+))?(?=[\s:)\],]|$)/;
  for (const mod of modules) {
    if (mod.status !== "failed") continue;
    for (const d of mod.details || []) {
      if (typeof d !== "string" || !d) continue;
      const m = d.match(PATH_RE);
      if (!m) continue;
      const file = m[1];
      // Skip obvious false-positives — bare filenames with no slash that
      // look like module-rule keys (e.g. "no-empty.eslint" would match).
      if (!file.includes("/") && file.split(".").length === 2 && file.length < 12) continue;
      // Take everything AFTER the matched path+line as the issue text.
      const start = (m.index ?? 0) + m[0].length;
      const issue = (d.slice(start).replace(/^[\s:—-]+/, "").trim() || d.trim()).slice(0, 500);
      issues.push({ file, issue, module: mod.name });
    }
  }
  return issues;
}

export async function GET(req: NextRequest) {
  const refused = await tickRefusal(req);
  if (refused) return refused;

  let sql;
  try { sql = getDb(); } catch {
    return NextResponse.json({ error: "Database not configured" }, { status: 503 });
  }

  const baseUrl = SITE_URL;

  // Find watches that are due for a check
  const due = (await sql`
    SELECT id, owner_login, target_type, target, interval_minutes, enabled,
           last_checked_at, last_status, last_issue_count, auto_fix_enabled
    FROM watches
    WHERE enabled = TRUE
      AND (
        last_checked_at IS NULL
        OR last_checked_at < NOW() - (interval_minutes || ' minutes')::INTERVAL
      )
    ORDER BY last_checked_at ASC NULLS FIRST
    LIMIT 10
  `) as unknown as WatchRow[];

  const results: Array<{ id: number; target: string; outcome: string; anomalies?: number; diagnosed?: boolean }> = [];
  let diagnosesUsed = 0;

  for (const watch of due) {
    const scanFn = watch.target_type === "server" ? scanServer : scanRepo;

    // Pull the watch's own scan history BEFORE recording the current scan,
    // so the anomaly baselines never include the data point being judged.
    let recentHistory: Array<{ status: string; totalIssues: number; durationMs: number }> = [];
    try {
      const rows = (await sql`
        SELECT after_issue_count, details FROM heal_history
        WHERE watch_id = ${watch.id} AND action = 'scan' AND status = 'success'
        ORDER BY completed_at DESC
        LIMIT 10
      `) as unknown as Array<{ after_issue_count: number | null; details: Record<string, unknown> | string | null }>;
      recentHistory = rows.map((r) => {
        const det = typeof r.details === "string" ? JSON.parse(r.details || "{}") : (r.details || {});
        return {
          status: String(det.status || "healthy"),
          totalIssues: Number(r.after_issue_count ?? 0),
          durationMs: Number(det.durationMs ?? 0),
        };
      });
    } catch {
      // History is an enhancement, never a blocker — anomaly rules that
      // need a baseline simply won't fire on this tick.
      recentHistory = [];
    }

    const scanStart = Date.now();
    const result = await scanFn(watch.target, baseUrl);

    if (!result) {
      await sql`
        INSERT INTO heal_history (watch_id, action, status, details, completed_at)
        VALUES (${watch.id}, 'scan', 'failed', ${JSON.stringify({ reason: "scan API error" })}, NOW())
      `;
      await sql`
        UPDATE watches SET last_checked_at = NOW(), last_status = 'down', updated_at = NOW()
        WHERE id = ${watch.id}
      `;
      results.push({ id: watch.id, target: watch.target, outcome: "scan-failed" });
      continue;
    }

    const durationMs = Date.now() - scanStart;
    await sql`
      INSERT INTO heal_history (watch_id, action, status, before_issue_count, after_issue_count, details, completed_at)
      VALUES (${watch.id}, 'scan', 'success', ${watch.last_issue_count || 0}, ${result.totalIssues},
              ${JSON.stringify({ durationMs, status: result.status, cut: result.cut })}, NOW())
    `;

    // ── Intelligence layer ────────────────────────────────────────────
    // Trend-aware anomaly detection against this watch's own history,
    // then a budget-capped Claude diagnosis when the status worsened.
    // Both are strictly additive: any failure here is recorded and the
    // tick continues (Forbidden #15/#16 — recover, but never silently).
    let anomalies: Array<{ kind: string; severity: string; detail: string }> = [];
    let diagnosed = false;
    try {
      anomalies = detectAnomalies({
        history: recentHistory,
        current: { status: result.status, totalIssues: result.totalIssues, durationMs },
        previousStatus: watch.last_status,
      });
      for (const a of anomalies) {
        await sql`
          INSERT INTO heal_history (watch_id, action, status, details, completed_at)
          VALUES (${watch.id}, 'anomaly', 'recorded',
                  ${JSON.stringify({ kind: a.kind, severity: a.severity, detail: a.detail, target: watch.target })}, NOW())
        `;
      }

      const critical = anomalies.some((a) => a.severity === "critical");
      if (critical && diagnosesUsed < MAX_DIAGNOSES_PER_TICK && process.env.ANTHROPIC_API_KEY) {
        const spendCheck = await checkServerSpend({ sql });
        if (!spendCheck.allowed) {
          console.warn(`[watches/tick] diagnosis skipped — server spend guard: ${spendCheck.reason}`);
          await sql`
            INSERT INTO heal_history (watch_id, action, status, details, completed_at)
            VALUES (${watch.id}, 'diagnosis', 'skipped',
                    ${JSON.stringify({ target: watch.target, reason: spendCheck.reason })}, NOW())
          `;
        } else {
          diagnosesUsed++;
          let diagUsage: { inputTokens: number; outputTokens: number } = { inputTokens: 0, outputTokens: 0 };
          const diag = await diagnoseWatchEvent({
            watch: { target: watch.target, target_type: watch.target_type },
            scanResult: result,
            anomalies,
            recentHistory,
            askClaude: (prompt: string) => askClaudeBounded(prompt, (u) => { diagUsage = u; }),
          });
          if (diag.ok) {
            await recordServerSpend({
              sql,
              route: "/api/watches/tick",
              model: CHEAP_MODEL,
              inputTokens: diagUsage.inputTokens,
              outputTokens: diagUsage.outputTokens,
            });
          }
          await sql`
            INSERT INTO heal_history (watch_id, action, status, details, completed_at)
            VALUES (${watch.id}, 'diagnosis', ${diag.ok ? "success" : "failed"},
                    ${JSON.stringify({ target: watch.target, diagnosis: diag.diagnosis, reason: diag.reason })}, NOW())
          `;
          diagnosed = diag.ok;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        await sql`
          INSERT INTO heal_history (watch_id, action, status, details, completed_at)
          VALUES (${watch.id}, 'anomaly', 'failed',
                  ${JSON.stringify({ reason: "intelligence layer error", error: message })}, NOW())
        `;
      } catch { /* error-ok — DB write of the error itself failed — nothing left to do */ }
    }

    // Trigger auto-fix for repos if issues found and auto-fix is enabled.
    // Every branch of this block now writes a heal_history row so the admin
    // panel always shows WHY auto-fix did or didn't open a PR — no more
    // silent skips. The old empty `catch {}` was the reason watchdog
    // appeared to do nothing on failing repos.
    if (watch.auto_fix_enabled && watch.target_type === "repo" && result.totalIssues > 0 && result.modules) {
      // Freshness gate (added 2026-06-01): skip auto-fix on repos whose
      // GitHub `pushed_at` is older than INACTIVE_PUSH_DAYS. Operator can
      // re-enable by removing the watch and re-adding it (forces them to
      // confirm the repo is current).
      const isActive = await repoIsActiveOnGitHub(watch.target);
      if (isActive === false) {
        await sql`
          INSERT INTO heal_history (watch_id, action, status, details, completed_at)
          VALUES (${watch.id}, 'auto_fix_pr', 'skipped',
                  ${JSON.stringify({ reason: "repo inactive — last push older than freshness window", inactivePushDays: INACTIVE_PUSH_DAYS })}, NOW())
        `;
        await sql`
          UPDATE watches
          SET last_checked_at = NOW(),
              last_status = ${result.status},
              last_issue_count = ${keptIssueCount(result, watch.last_issue_count)},
              updated_at = NOW()
          WHERE id = ${watch.id}
        `;
        results.push({ id: watch.id, target: watch.target, outcome: "skipped-stale" });
        continue;
      }
      try {
        const fixableIssues = extractFixableIssues(result.modules);
        const fixSpend = fixableIssues.length > 0 && process.env.ANTHROPIC_API_KEY
          ? await checkServerSpend({ sql })
          : null;
        if (fixableIssues.length === 0) {
          // The scan found issues but the extractor couldn't turn any of
          // them into {file, issue} triples. Log so we can see WHICH
          // module's detail format we don't yet parse.
          const moduleSamples = result.modules
            .filter((m) => m.status === "failed")
            .slice(0, 3)
            .map((m) => ({ name: m.name, sampleDetail: (m.details || [])[0] || null }));
          await sql`
            INSERT INTO heal_history (watch_id, action, status, details, completed_at)
            VALUES (${watch.id}, 'auto_fix_pr', 'skipped',
                    ${JSON.stringify({ reason: "no fixable issues extracted from scan", issuesFound: result.totalIssues, moduleSamples })}, NOW())
          `;
        } else if (fixSpend && !fixSpend.allowed) {
          // Daily server-key ceiling (Usage Doctrine Meter 3): the scan above
          // already ran and was recorded; only the AI fix step is skipped,
          // and the skip is written down, never silent. The spend of a fix
          // that does run is booked by /api/scan/fix (server-key calls only).
          const { code, message } = describeNotChecked(fixSpend);
          console.warn(`[watches/tick] auto-fix skipped — server spend guard: ${fixSpend.reason}`);
          await sql`
            INSERT INTO heal_history (watch_id, action, status, details, completed_at)
            VALUES (${watch.id}, 'auto_fix_pr', 'skipped',
                    ${JSON.stringify({ reason: code, notChecked: message, issuesFound: fixableIssues.length })}, NOW())
          `;
        } else {
          const fixAdminToken = deriveAdminToken();
          const fixHeaders: Record<string, string> = { "Content-Type": "application/json" };
          if (fixAdminToken) fixHeaders["x-admin-token"] = fixAdminToken;
          // Names this call as automatic so /api/scan/fix books its tokens on
          // the server account; honoured only with the admin token above.
          fixHeaders[AUTOMATIC_CALLER_HEADER] = WATCH_AUTO_FIX_CALLER;
          const fixRes = await fetch(`${baseUrl}/api/scan/fix`, {
            method: "POST",
            headers: fixHeaders,
            body: JSON.stringify({
              repoUrl: `https://github.com/${watch.target}`,
              issues: fixableIssues,
              tier: "full",
            }),
          });
          let fixData: { prUrl?: string; issuesFixed?: number; error?: string } = {};
          try {
            fixData = await fixRes.json();
          } catch (parseErr) {
            // Non-fatal — record the parse failure so we see it, but keep
            // going with empty data so we still write a heal_history row.
            fixData = { error: `response parse: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}` };
          }
          const prUrl = fixData.prUrl || null;
          await sql`
            INSERT INTO heal_history (watch_id, action, status, pr_url, details, completed_at)
            VALUES (${watch.id}, 'auto_fix_pr', ${prUrl ? "success" : "failed"}, ${prUrl},
                    ${JSON.stringify({
                      issuesFixed: fixData.issuesFixed || 0,
                      issuesFound: fixableIssues.length,
                      httpStatus: fixRes.status,
                      error: fixData.error || null,
                    })}, NOW())
          `;
        }
      } catch (err) {
        // Record the real error so the admin panel shows what broke.
        const message = err instanceof Error ? err.message : String(err);
        await sql`
          INSERT INTO heal_history (watch_id, action, status, details, completed_at)
          VALUES (${watch.id}, 'auto_fix_pr', 'failed',
                  ${JSON.stringify({ reason: "exception during auto-fix", error: message })}, NOW())
        `;
      }
    }

    await sql`
      UPDATE watches
      SET last_checked_at = NOW(),
          last_status = ${result.status},
          last_issue_count = ${keptIssueCount(result, watch.last_issue_count)},
          updated_at = NOW()
      WHERE id = ${watch.id}
    `;

    results.push({ id: watch.id, target: watch.target, outcome: result.status, anomalies: anomalies.length, diagnosed });
  }

  // ── Platform medic sweep (docs/ops/MEDIC.md) ────────────────────────
  // Carried by this tick so the medic needs NO new cron entry (KI #41:
  // only the two ticks fire scheduled work). It self-gates to ~30 min and
  // must never take the watchdog down — a sweep error is reported in the
  // response, not thrown. Its only AI spend is the surgeon and fixer rungs
  // (KI #119 rung a), gated by lib/medic/budget.js; `fetch` and the
  // git-host client are handed in here so the rungs are pure and their
  // tests count the calls. listWorkflowRuns / fetchWorkflowRunLogs are the
  // read-only pair the ci:main-red probe and the fixer read runs through.
  let medic: unknown = null;
  try {
    const { runMedicSweep } = require("@/app/lib/medic/run") as {
      runMedicSweep: (deps: Record<string, unknown>) => Promise<unknown>;
    };
    const mailTransport = require("@/app/lib/mail-transport") as Record<string, unknown> & {
      deliver: unknown;
    };
    medic = await runMedicSweep({
      sql,
      env: process.env,
      now: new Date(),
      mailTransport,
      deliver: mailTransport.deliver,
      fetch: globalThis.fetch,
      gluecron: {
        resolveRepoAuth,
        resolveBaseBranchSha,
        fetchBlob,
        fetchFileSha,
        createBranch,
        upsertFile,
        openPullRequest,
        listWorkflowRuns,
        fetchWorkflowRunLogs,
        webBase: gluecronWebBase(),
      },
      fetchJson: async (path: string) => {
        const res = await fetch(`${baseUrl}${path}`, { cache: "no-store" });
        return res.json();
      },
    });
  } catch (err) {
    medic = { ran: false, reason: "sweep errored", error: err instanceof Error ? err.message : String(err) };
  }

  // ── Adoption-events retention (GT-D.1; Craig 2026-10-27: "13 months") ──
  // Rides this tick like the medic: no new timer. It self-gates to once a day
  // on a database marker (lib/maintenance-runs.js), deletes in bounded
  // batches, and reports `not_checked` with the reason when it could not run.
  let adoptionRetention: unknown = null;
  try {
    const { runAdoptionRetention } = require("@/app/lib/adoption-retention-job") as {
      runAdoptionRetention: (opts: { sql: unknown; now?: Date }) => Promise<unknown>;
    };
    adoptionRetention = await runAdoptionRetention({ sql, now: new Date() });
  } catch (err) {
    adoptionRetention = { ran: false, state: "not_checked", reason: `errored: ${err instanceof Error ? err.message : String(err)}` };
  }

  // Mission Control S0 heartbeats. Failures are reported, never thrown.
  const watchesBeat = await beat(sql, "watches_tick", "ok", { checked: due.length });
  const medicRan = (medic as { ran?: boolean; reason?: string } | null)?.ran === true;
  const medicErrored = (medic as { reason?: string } | null)?.reason === "sweep errored";
  // A "swept recently" skip is not a new sweep, so it is not a beat.
  const medicBeat = medicRan || medicErrored
    ? await beat(sql, "medic", medicRan ? "ok" : "error", {})
    : { state: "ok" as const, skipped: "no new sweep this tick" };

  return NextResponse.json({
    checked: due.length,
    results,
    medic,
    persistence: watchesBeat.state === "ok" && medicBeat.state === "ok" ? { state: "ok" } : { watches_tick: watchesBeat, medic: medicBeat },
    adoptionRetention,
    timestamp: new Date().toISOString(),
  });
}

// Cron schedulers are heterogeneous: Vercel's built-in cron issues GET, while
// curl/systemd/GitHub-Actions stopgaps and our own deploy docs use POST. This
// route was GET-only, so every POST scheduler got a silent 405 and watches
// never ran off-Vercel — the same class of invisible outage as the disarmed
// cron stopgap. /api/scan/worker/tick already exports both; match it.
export const POST = GET;
