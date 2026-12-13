/**
 * Scan Status API — Reads scan result from Stripe payment intent metadata.
 *
 * GET /api/scan/status?id=<checkoutSessionId>
 *
 * The answer is the scan's REAL state, never an estimate:
 *   complete / failed  the stored result, with every module's row
 *   queued / running   the scan row exists and is not finished (`ageSeconds`
 *                      says how long it has waited; no module rows, no
 *                      percentage: the engine reports once, when it finishes)
 *   not_started        paid, and no scan has begun: the page starts it
 *   awaiting_payment   checkout not completed
 *   expired            the checkout session was cancelled
 * A missing id is HTTP 400, an id that names no scan is HTTP 404, and a lookup
 * that itself broke is HTTP 503, each with a JSON `error` and `code`.
 */

import { NextRequest, NextResponse } from "next/server";
import https from "https";
import { getDb } from "../../../lib/db";
import { customerFailure, customerScanSummary } from "@/app/lib/not-checked-copy";
import { customerModules } from "@/app/lib/customer-scan-payload";

// GT-F.99: a CI fix recorded as ci_fix.not_checked is told to the customer here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadCiFixNotice } = require("@/app/lib/ci-fix-notice") as {
  loadCiFixNotice: (sql: unknown, repoUrl: unknown) => Promise<{ status: string; sentence: string } | null>;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withFindingIds } = require("@/app/lib/paid-fix-worklist") as { withFindingIds: (modules: unknown) => unknown };
const { recordStatusViewed, recordStatusDownloaded } = require("@/app/lib/scan-evidence-hooks") as {
  recordStatusViewed: (sql: unknown, o: Record<string, unknown>) => Promise<unknown>;
  recordStatusDownloaded: (sql: unknown, o: Record<string, unknown>) => Promise<unknown>;
};

// One definition of "this stored scan was cut short" (gate-verdict.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verdictFieldsOf, storedVerdictOf, engineMetaFromMetadata, completedModulesOf } = require("@/app/lib/gate-verdict") as {
  verdictFieldsOf: (engineMeta: unknown) => VerdictFields;
  storedVerdictOf: (row: { status: string; score: unknown; results: unknown }) => VerdictFields & { gradeWithheld: string | null };
  engineMetaFromMetadata: (metadata: Record<string, string> | undefined) => Record<string, unknown> | null;
  completedModulesOf: (r: unknown, total: number) => number;
};

/** The verdict every paid-scan read carries (gate-verdict.js `verdictFieldsOf`): the same fields from the DB row and from the Stripe metadata fallback. */
interface VerdictFields {
  engineMeta: { gateStatus: string; deferred: Array<{ module: string }>; budget: { ran?: number } | null } | null;
  partial: Record<string, unknown> | null;
  checked: "full" | "partial" | "not_checked";
}

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";

function stripeGet(path: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.stripe.com",
        port: 443,
        path,
        method: "GET",
        headers: { Authorization: `Bearer ${STRIPE_SECRET_KEY}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
          } catch {
            resolve({});
          }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(10000, () => { req.destroy(); reject(new Error("Stripe timeout")); });
    req.end();
  });
}

function parseModulesFromMetadata(meta: Record<string, string>): Array<Record<string, unknown>> {
  const modules: Array<Record<string, unknown>> = [];

  // Collect chunked module data: modules_0, modules_1, etc.
  let allModuleData = "";
  for (let i = 0; i < 10; i++) {
    const chunk = meta[`modules_${i}`];
    if (!chunk) break;
    allModuleData += (allModuleData ? "|" : "") + chunk;
  }

  if (allModuleData) {
    for (const entry of allModuleData.split("|")) {
      const parts = entry.split(":");
      if (parts.length >= 5) {
        modules.push({
          name: parts[0],
          status: parts[1],
          checks: parseInt(parts[2]) || 0,
          issues: parseInt(parts[3]) || 0,
          duration: parseInt(parts[4]) || 0,
        });
      }
    }
  }

  // Fallback: use modules_list
  if (modules.length === 0 && meta.modules_list) {
    for (const name of meta.modules_list.split(",")) {
      if (name.trim()) {
        modules.push({ name: name.trim(), status: "passed", checks: 0, issues: 0, duration: 0 });
      }
    }
  }

  return modules;
}

/** Whole seconds since `from` (a Date or ISO string), never negative. */
function ageSecondsSince(from: unknown): number | null {
  const t = from ? new Date(from as string).getTime() : NaN;
  return Number.isFinite(t) ? Math.max(0, Math.round((Date.now() - t) / 1000)) : null;
}

const EMPTY_RESULT = { progress: 0, modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0 };

export async function GET(req: NextRequest) {
  const scanId = req.nextUrl.searchParams.get("id");

  if (!scanId) {
    return NextResponse.json(
      { id: null, error: "A scan id is required: GET /api/scan/status?id=<session id>", code: "MISSING_ID", ...EMPTY_RESULT },
      { status: 400 },
    );
  }

  // ──────────────────────────────────────────────────
  // Try database first (new path)
  // ──────────────────────────────────────────────────
  let dbFailed = false;
  try {
    const sql = getDb();

    // Look up by session_id (the checkout session ID the client has)
    const rows = await sql`SELECT id, session_id, customer_email, repo_url, tier, status, score, results,
      summary, duration_ms, modules_run, created_at, completed_at
      FROM scans WHERE session_id = ${scanId} LIMIT 1`;

    if (rows.length > 0) {
      const scan = rows[0] as Record<string, unknown>;
      const dbStatus = scan.status as string;
      const results = scan.results as Array<Record<string, unknown>> | null;

      if (dbStatus === "completed" || dbStatus === "failed") {
        // Each stored finding carries its id: the fix route's selection names findings by it (paid-fix-worklist.js).
        const modules = Array.isArray(results) ? withFindingIds(results) as Array<Record<string, unknown>> : [];
        const totalIssues = modules.reduce(
          (sum, m) => sum + ((m.issues as number) || 0), 0
        );

        // The verdict this row stores (runScanJob keeps the modules the budget
        // never started beside the ones that ran): partial / checked / engineMeta
        // and the withheld grade, through the same function the metadata
        // fallback below uses, so a cut paid scan never reads complete, score 0
        // or "All Clear" on either path (GT-3.12).
        const verdict = storedVerdictOf({ status: dbStatus, score: scan.score, results });
        const { gradeWithheld, ...verdictFields } = verdict;
        const ciFix = await loadCiFixNotice(sql, scan.repo_url);
        const ran = verdictFields.engineMeta?.budget?.ran;
        const token = req.cookies?.get?.("gatetest_customer")?.value;
        const isDownload = req.nextUrl.searchParams.get("download") === "1";
        if (dbStatus === "completed" && verdictFields.checked !== "not_checked" && token) {
          try {
            const { accountFromToken } = require("@/app/lib/verified-account") as { accountFromToken: (t: string, s: string) => { state: string; email?: string; login?: string | null } };
            const evPayload = { viewer: accountFromToken(token, process.env.SESSION_SECRET || ""), scan, fallbackScanId: scanId, req };
            await (isDownload ? recordStatusDownloaded(sql, evPayload) : recordStatusViewed(sql, evPayload));
          } catch (evErr) { // error-ok — evidence logging must never degrade status lookup to 503
            console.warn("[api/scan/status] evidence write failed:", evErr instanceof Error ? evErr.message : String(evErr));
          }
        }
        const dlHeaders = isDownload && dbStatus === "completed" && verdictFields.checked !== "not_checked"
          ? { headers: { "Content-Disposition": `attachment; filename="gatetest-scan-${scanId.replace(/[^a-zA-Z0-9_-]/g, "")}.json"`, "Cache-Control": "no-store" } }
          : undefined;

        return NextResponse.json({
          id: scanId,
          status: dbStatus === "completed" ? "complete" : "failed",
          progress: 100,
          modules: customerModules(modules),
          totalModules: modules.length,
          // A module that did not complete (stamped `crashed`) is never counted as scanned (GT-F.94).
          completedModules: completedModulesOf({ modules }, typeof ran === "number" ? ran : modules.length),
          totalIssues,
          totalFixed: 0,
          repoUrl: scan.repo_url,
          tier: scan.tier,
          completedAt: scan.completed_at,
          duration: scan.duration_ms || 0,
          // A cut, report-only or fallback scan has no score, and a row stored
          // before GT-F.15 is judged by what it stores (GT-F.84): null and a
          // reason, never a number a client would grade.
          score: gradeWithheld ? null : (scan.score || 0),
          gradeWithheld,
          ...verdictFields,
          ciFix,
          error: dbStatus === "failed" ? (scan.summary ? customerScanSummary(scan.summary) : "Scan failed") : null,
        }, dlHeaders);
      }

      // Not finished: say which, and how long it has waited. No module rows
      // and no percentage — the engine reports once, when it finishes.
      if (dbStatus === "pending" || dbStatus === "running") {
        return NextResponse.json({
          id: scanId,
          status: dbStatus === "pending" ? "queued" : "running",
          ageSeconds: ageSecondsSince(scan.created_at),
          ...EMPTY_RESULT,
          repoUrl: scan.repo_url,
          tier: scan.tier,
        });
      }
    }
  } catch {
    // error-ok — DB not available — fall through to Stripe metadata
    dbFailed = true;
  }

  // ──────────────────────────────────────────────────
  // Fallback: Stripe metadata (for old scans / no DB)
  // ──────────────────────────────────────────────────
  if (!STRIPE_SECRET_KEY && dbFailed) {
    return NextResponse.json(
      { id: scanId, error: "The scan status lookup failed. Try again in a moment.", code: "STATUS_LOOKUP_FAILED", ...EMPTY_RESULT },
      { status: 503 },
    );
  }
  if (!STRIPE_SECRET_KEY) {
    // The database had no row and there is no payment record to ask: this id
    // names no scan we can find (or the lookup could not reach either store).
    return NextResponse.json(
      { id: scanId, error: "No scan matches this id", code: "UNKNOWN_SCAN", ...EMPTY_RESULT },
      { status: 404 },
    );
  }

  try {
    // Step 1: Get checkout session
    const session = (await stripeGet(`/v1/checkout/sessions/${scanId}`)) as {
      payment_intent?: string;
      metadata?: Record<string, string>;
      status?: string;
      created?: number;
      error?: { message?: string };
    };

    if (session.error) {
      return NextResponse.json(
        { id: scanId, error: "No scan matches this id", code: "UNKNOWN_SCAN", ...EMPTY_RESULT },
        { status: 404 },
      );
    }

    const sessionMeta = session.metadata || {};
    const tier = sessionMeta.tier || "full";
    const repoUrl = sessionMeta.repo_url || "";

    // No payment intent — checkout not completed yet
    if (!session.payment_intent) {
      return NextResponse.json({ id: scanId, status: "awaiting_payment", ...EMPTY_RESULT, repoUrl, tier });
    }

    // Step 2: Get payment intent
    const pi = (await stripeGet(`/v1/payment_intents/${session.payment_intent}`)) as {
      metadata?: Record<string, string>;
      status?: string;
    };

    const piMeta = pi.metadata || {};
    const piStatus = pi.status;

    // ──────────────────────────────────────────────────
    // PRIORITY 1: Check if scan_status exists in metadata
    // This is the DEFINITIVE answer — if it's there, the scan finished
    // ──────────────────────────────────────────────────
    if (piMeta.scan_status) {
      const modules = parseModulesFromMetadata(piMeta);
      // A cut run (GT-3.12) stores its verdict and budget numbers beside the
      // result; read back through the same functions the run route used, so
      // this page can never call a stored cut scan "all passed".
      const storedMeta = engineMetaFromMetadata(piMeta);

      return NextResponse.json({
        id: scanId,
        status: piMeta.scan_status === "complete" ? "complete" : "failed",
        progress: 100,
        modules: customerModules(modules),
        totalModules: parseInt(piMeta.total_modules || "0"),
        completedModules: completedModulesOf({ engineMeta: storedMeta }, parseInt(piMeta.total_modules || "0")),
        totalIssues: parseInt(piMeta.total_issues || "0"),
        totalFixed: parseInt(piMeta.total_fixed || "0"),
        repoUrl: piMeta.repo_url || repoUrl,
        tier: piMeta.tier || tier,
        completedAt: piMeta.scan_completed,
        duration: parseInt(piMeta.scan_duration || "0"),
        error: piMeta.scan_status === "failed" ? (piMeta.scan_error ? customerFailure(piMeta.scan_error) : "Scan failed") : null,
        ...verdictFieldsOf(storedMeta),
      });
    }

    // ──────────────────────────────────────────────────
    // PRIORITY 2: Payment cancelled without scan result
    // Distinguish "session expired before scan could run" (card hold
    // auto-released, no charge) from "scan ran and failed".
    // ──────────────────────────────────────────────────
    if (piStatus === "canceled") {
      return NextResponse.json({
        id: scanId,
        status: "expired",
        progress: 0,
        modules: [],
        totalModules: 0,
        completedModules: 0,
        totalIssues: 0,
        totalFixed: 0,
        repoUrl, tier,
        canRetry: true,
        error: "This checkout session expired before the scan could start. No charge was made — start a new scan to try again.",
      });
    }

    // ──────────────────────────────────────────────────
    // PRIORITY 3: paid, and no result stored. Nothing here proves a scan is
    // running, so the page starts it (the run route claims the purchase
    // atomically, so a second start is refused, never run twice).
    // ──────────────────────────────────────────────────
    return NextResponse.json({ id: scanId, status: "not_started", ...EMPTY_RESULT, repoUrl, tier });

  } catch (err) {
    console.error("[api/scan/status] STATUS_LOOKUP_FAILED:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { id: scanId, error: "The scan status lookup failed. Try again in a moment.", code: "STATUS_LOOKUP_FAILED", ...EMPTY_RESULT },
      { status: 503 },
    );
  }
}
