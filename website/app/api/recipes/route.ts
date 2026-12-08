/**
 * /api/recipes — Memory-as-a-Service endpoint for the cross-customer
 * fix-recipe flywheel.
 *
 * THE STRATEGIC PIECE: every opt-in GateTest customer who runs the
 * auto-fix loop and produces a successful fix can sync that recipe
 * here. Every other customer queries here BEFORE invoking Claude,
 * gets a high-confidence pre-computed recipe back, and avoids the
 * Claude round-trip entirely. The engine compounds across the whole
 * user base instead of starting from zero per customer.
 *
 * Privacy:
 *   - We store only `(module, finding-type, file-extension, before-hash,
 *     before-snippet, after-snippet, confidence, usage_count)`. NO file
 *     paths, NO repo names, NO user identifiers ever land in the table.
 *     The existing `fix-recipe-store.js` enforces this at the write
 *     layer; this route is a thin transport wrapper.
 *   - Snippets are capped at 2KB per the store's MAX_SNIPPET_BYTES.
 *   - BOTH reads and writes need the shared recipe-store token
 *     (GATETEST_RECIPE_STORE_TOKEN, Bearer). A snippet is source code
 *     from whatever repository a fix was distilled on, and the table has
 *     no tenant or repository column, so the feed is never public.
 *     Tenant scoping of the table is a flywheel-ADR decision, not done here.
 *     An IP-based rate limit also bounds a single malicious source.
 *   - Confidence-weighted reads — low-confidence recipes (< 0.6) are
 *     never returned, so a single bad PUT can't poison real customers.
 *
 * Wire format matches `recipe-store-remote.js` (the customer-side glue
 * that lives in the action / CLI):
 *   GET  /api/recipes?module=&finding=&ext=
 *        → { recipes: [{ module, finding_type, file_extension,
 *                         before_snippet, after_snippet, confidence,
 *                         usage_count }] }
 *   PUT  /api/recipes
 *        body: { module, findingType (or issue), filePath, beforeContent,
 *                afterContent, confidenceDelta? }
 *        → { ok: true, action: 'recorded' }
 *
 * Failure mode: every error returns 200/204/null-shape so the customer's
 * fix flow never stalls on us. The remote store is best-effort — if our
 * endpoint is down, the customer's local recipe store + Claude fallback
 * still ship the fix.
 */

import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { readJsonBody } from "@/app/lib/json-body";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 10;

// CommonJS interop — the recipe store + db live in the existing
// website lib/ directory and are CommonJS-shaped per the established
// pattern (see fix-recipe-store.js for the contract).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const recipeStore = require("@/app/lib/fix-recipe-store") as {
  recordRecipe: (opts: {
    sql: unknown;
    module: string;
    issue: string;
    filePath: string;
    beforeContent: string;
    afterContent: string;
    confidenceDelta?: number;
  }) => Promise<void>;
  getRecipeStats: (opts: { sql: unknown }) => Promise<unknown>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const dbModule = require("@/app/lib/db") as {
  getDb: () => unknown;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { requireSchema } = require("@/app/lib/migrate/require-schema") as {
  requireSchema: (minVersion: number) => Promise<{ ok: true } | { ok: false; state: "not_checked"; reason: string }>;
};

// Minimum confidence a recipe must have before we return it from GET.
// Recipes start at 0.5 baseline and only climb via repeated successful
// reuse — a recipe below 0.6 hasn't proven itself.
const MIN_CONFIDENCE_TO_RETURN = 0.6;

// Per-IP rate limit: PUT (write) is bounded to 30 per minute, GET (read) to
// 600 per minute. The counts live in Postgres (app/lib/db-rate-limit.js), so
// they hold across instances; a store failure fails OPEN to the per-instance
// count and is logged. (Until 2026-10-27 this was a per-process Map.)
import { dbLimiter } from "@/app/lib/db-rate-limit";
const _getLimiter = dbLimiter({ namespace: "recipes-get", preset: { windowMs: 60_000, maxRequests: 600 }, failMode: "open" });
const _putLimiter = dbLimiter({ namespace: "recipes-put", preset: { windowMs: 60_000, maxRequests: 30 }, failMode: "open" });

async function checkRate(req: NextRequest, method: "GET" | "PUT"): Promise<boolean> {
  const verdict = await (method === "PUT" ? _putLimiter : _getLimiter).guard(req);
  return verdict.allowed;
}

// One definition of "does this request carry the recipe-store token". No token
// configured → "unconfigured" (503, never open); absent or wrong → "denied" (401).
function tokenVerdict(req: NextRequest): "ok" | "unconfigured" | "denied" {
  const expectedToken = process.env.GATETEST_RECIPE_STORE_TOKEN || "";
  if (!expectedToken) return "unconfigured";
  const auth = req.headers.get("authorization") || "";
  const presented = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const a = Buffer.from(presented);
  const b = Buffer.from(expectedToken);
  if (!presented || a.length !== b.length || !timingSafeEqual(a, b)) return "denied";
  return "ok";
}

const NO_STORE = { "cache-control": "no-store", vary: "Authorization" };

// Per-field ceilings enforced here, before the store's own 2 KB snippet cut.
const MAX_CONTENT_CHARS = 200_000;
// 1 MiB wire cap: accommodates two MAX_CONTENT_CHARS fields (400k chars total) plus JSON escaping & metadata.
const MAX_BODY_BYTES = 1024 * 1024;

// ─── GET — return high-confidence recipes (token holder only) ──────────────────────────────
//
// Query params (all optional — filters apply if present):
//   ?module=         filter by module name (ssrf, secrets, tlsSecurity, ...)
//   ?finding=        filter by extracted finding-type slug
//   ?ext=            filter by file extension (ts, tsx, py, ...)
//   ?limit=          max rows to return (default 50, capped at 200)
//
// All params are optional because the customer-side `recipe-store-remote`
// does a single GET and filters client-side. Server-side filtering is
// just a performance optimisation.
// The feed is token-gated: rows hold source snippets with no tenant column.
export async function GET(req: NextRequest) {
  if (!(await checkRate(req, "GET"))) {
    return NextResponse.json(
      { recipes: [], reason: "rate-limited" },
      { status: 429, headers: NO_STORE },
    );
  }
  const verdict = tokenVerdict(req);
  if (verdict === "unconfigured") {
    return NextResponse.json({ reason: "not-available" }, { status: 503, headers: NO_STORE });
  }
  if (verdict === "denied") {
    return NextResponse.json({ reason: "unauthorized" }, { status: 401, headers: NO_STORE });
  }

  try {
    const url = new URL(req.url);
    const moduleParam = url.searchParams.get("module") || "";
    const findingParam = url.searchParams.get("finding") || "";
    const extParam = url.searchParams.get("ext") || "";
    const limit = Math.min(
      Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50),
      200,
    );

    const sql = dbModule.getDb() as (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => Promise<Array<Record<string, unknown>>>;

    // The table is owned by the migration runner (ADR-003). Behind it, say so: never a 200 with empty data.
    const schema = await requireSchema(1);
    if (!schema.ok) {
      return NextResponse.json(
        { recipes: [], state: "not_checked", reason: "schema-not-checked", detail: schema.reason },
        { status: 503, headers: NO_STORE },
      );
    }

    // Conditional filters compose at query time. Empty string = no filter.
    // Confidence threshold + usage_count tiebreak so the most-trusted
    // recipes land at the top of the response list.
    const rows = await sql`
      SELECT module, finding_type, file_extension, before_snippet,
             after_snippet, confidence, usage_count
      FROM fix_recipes
      WHERE confidence >= ${MIN_CONFIDENCE_TO_RETURN}
        AND (${moduleParam}  = '' OR module         = ${moduleParam})
        AND (${findingParam} = '' OR finding_type   = ${findingParam})
        AND (${extParam}     = '' OR file_extension = ${extParam})
      ORDER BY confidence DESC, usage_count DESC
      LIMIT ${limit}
    `;

    return NextResponse.json(
      { recipes: rows },
      { headers: NO_STORE },
    );
  } catch (err) {
    // Best-effort: never break the customer's fix flow.
    console.error("[/api/recipes GET] error:", err);
    return NextResponse.json({ recipes: [], error: "store-unavailable" }, { headers: NO_STORE });
  }
}

// ─── PUT — upsert a single recipe ──────────────────────────────────────
//
// Body shape (matches what recipe-store-remote sends):
//   {
//     module: string,
//     findingType?: string,  // OR `issue` (legacy)
//     issue?: string,
//     filePath: string,      // used to derive file_extension only — NOT stored
//     beforeContent: string,
//     afterContent: string,
//     confidenceDelta?: number
//   }
export async function PUT(req: NextRequest) {
  if (!(await checkRate(req, "PUT"))) {
    return NextResponse.json(
      { ok: false, reason: "rate-limited" },
      { status: 429 },
    );
  }

  // WRITES require the shared recipe-store token — the same
  // GATETEST_RECIPE_STORE_TOKEN the CLI client already sends as a Bearer.
  // Unauthenticated PUT let anyone publish an `after_snippet` that every
  // CLI / website fix consumer would then apply to customer code (recipe
  // poisoning, 2026-08-18 audit). No token configured → writes are
  // unavailable (503), never open.
  const verdict = tokenVerdict(req);
  if (verdict === "unconfigured") {
    return NextResponse.json({ ok: false, reason: "recipe-writes-not-configured" }, { status: 503 });
  }
  if (verdict === "denied") {
    return NextResponse.json({ ok: false, reason: "unauthorized" }, { status: 401 });
  }

  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      { ok: false, reason: read.status === 413 ? "payload-too-large" : "invalid-json" },
      { status: read.status },
    );
  }
  const body = read.body;

  // Schema validation — fail closed. We accept ONLY known fields and
  // ignore any extras (prevents accidental data-shape drift).
  const moduleName = typeof body.module === "string" ? body.module.slice(0, 64) : "";
  const issue =
    typeof body.findingType === "string" ? body.findingType.slice(0, 256) :
    typeof body.issue === "string" ? body.issue.slice(0, 256) : "";
  const filePath = typeof body.filePath === "string" ? body.filePath.slice(0, 512) : "";
  const beforeContent = typeof body.beforeContent === "string" ? body.beforeContent : "";
  const afterContent = typeof body.afterContent === "string" ? body.afterContent : "";
  // The CLIENT does not get to vote on confidence. A submitted recipe starts
  // at the store's base (0.5) and only earns promotion through server-
  // observed successes; a client delta of +0.4 used to reach 0.9 — above the
  // 0.65 apply threshold — on first submission.
  const confidenceDelta = 0;

  if (
    beforeContent.length > MAX_CONTENT_CHARS ||
    afterContent.length > MAX_CONTENT_CHARS ||
    [moduleName, issue, filePath, beforeContent, afterContent].some((v) => v.includes("\u0000"))
  ) {
    return NextResponse.json({ ok: false, reason: "invalid-fields" }, { status: 400 });
  }

  if (!moduleName || !issue || !filePath || !beforeContent || !afterContent) {
    return NextResponse.json(
      { ok: false, reason: "missing-fields" },
      { status: 400 },
    );
  }

  // The store enforces snippet length cap (MAX_SNIPPET_BYTES = 2048) and
  // does the SHA-256 hashing of beforeContent — so this route doesn't
  // need to defend further; it just hands the inputs through.
  try {
    const sql = dbModule.getDb();
    await recipeStore.recordRecipe({
      sql,
      module: moduleName,
      issue,
      filePath,
      beforeContent,
      afterContent,
      confidenceDelta,
    });
    return NextResponse.json({ ok: true, action: "recorded" });
  } catch (err) {
    if ((err as { code?: string })?.code === "schema_not_checked") {
      return NextResponse.json({ ok: false, reason: "schema-not-checked", state: "not_checked" }, { status: 503 });
    }
    console.error("[/api/recipes PUT] error:", err);
    return NextResponse.json(
      { ok: false, reason: "store-error" },
      { status: 500 },
    );
  }
}

// Block other methods explicitly — Next defaults to 405 but a JSON shape
// helps the customer-side remote-store know it's not a transient error.
export async function POST() {
  return NextResponse.json(
    { ok: false, reason: "method-not-allowed", hint: "Use PUT to upsert a recipe" },
    { status: 405 },
  );
}

export async function DELETE() {
  return NextResponse.json(
    { ok: false, reason: "method-not-allowed" },
    { status: 405 },
  );
}
