/**
 * Customer Dashboard API — fetch scan history for the signed-in customer.
 *
 * POST /api/dashboard
 *   Auth: gatetest_customer session cookie (OAuth sign-in). The lookup
 *   email comes from the VERIFIED session payload (and only when the
 *   provider verified that address, lib/verified-account-core.js) — never from the
 *   request body. A client-supplied email would let anyone enumerate any
 *   customer's scan history, repos, and total spend (fixed 2026-07-23;
 *   previously the body email was trusted with only IP rate limiting).
 *   Returns: { scans: [...], customer: {...} } · 401 when not signed in ·
 *   403 email_not_verified when the session's address is not verified.
 */

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "../../lib/db";
import { withTenantTransaction } from "@/app/lib/tenant-rls.js";
import { getOAuthConfig, CUSTOMER_COOKIE_NAME } from "../../lib/customer-session";
import { accountFromToken, emailNotVerified } from "../../lib/verified-account";
import { dbLimiter } from "@/app/lib/db-rate-limit";

// One definition of "this stored scan may not wear a score" (gate-verdict.js).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { storedGradeWithheldOf, storedScoreForRead, ungradedBadgeText } = require("@/app/lib/gate-verdict") as {
  storedGradeWithheldOf: (row: { status: unknown; score: unknown; results: unknown }) => string | null;
  storedScoreForRead: (row: { status: unknown; score: unknown; results: unknown }) => number | null;
  ungradedBadgeText: () => string;
};

const _dashboardLimiter = dbLimiter({ namespace: "dashboard", preset: "dashboard", failMode: "open" });

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  const _rl = await _dashboardLimiter.guard(req);
  if (!_rl.allowed) {
    return NextResponse.json(_rl.body, {
      status: _rl.status ?? 429,
      headers: _rl.headers as Record<string, string>,
    });
  }
  // The session cookie is the credential: only this site may use it on a POST.
  if (!csrfOk(req)) return NextResponse.json({ error: "cross_origin" }, { status: 403, headers: { "cache-control": "no-store" } });
  // Identity comes from the verified session cookie, not the body.
  // Fall back to SESSION_SECRET directly so non-GitHub sign-in providers
  // (Google, GitLab, Merjax, email+password) still work if GitHub OAuth vars
  // are unset.
  const oauth = getOAuthConfig();
  const sessionSecret = (oauth.ok && oauth.config && oauth.config.sessionSecret) || process.env.SESSION_SECRET || "";
  if (!sessionSecret) {
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }
  const cookieStore = await cookies();
  const token = cookieStore.get(CUSTOMER_COOKIE_NAME)?.value;
  const account = accountFromToken(token, sessionSecret);
  if (account.state === "signed_out") {
    return NextResponse.json(
      { error: "Sign in to view your scan history" },
      { status: 401 }
    );
  }
  // An address the provider did not verify is not this account's scan list.
  if (account.state === "unverified") return emailNotVerified();

  const email = account.email;

  try {
    const sql = getDb();

    const [scans, customers] = (await withTenantTransaction(sql, email, (tx) => [
      tx`
        SELECT
          id, session_id, repo_url, tier, status, score, results,
          duration_ms, tier_price_usd, summary,
          created_at, completed_at
        FROM scans
        WHERE LOWER(customer_email) = ${email}
        ORDER BY created_at DESC
        LIMIT 50
      `,
      tx`
        SELECT email, github_login, total_scans, total_spent_usd, created_at
        FROM customers
        WHERE LOWER(email) = ${email}
        LIMIT 1
      `,
    ])) as [Array<Record<string, unknown>>, Array<Record<string, unknown>>];

    // A cut, report-only or fallback scan shows no score (GT-F.84): the row's
    // number is withheld and the reason is said. `results` is read only to
    // decide that and is not sent.
    const shown = scans.map((row) => {
      const { results, ...rest } = row as Record<string, unknown>;
      const withheld = storedGradeWithheldOf({ status: rest.status, score: rest.score, results });
      return {
        ...rest,
        score: storedScoreForRead({ status: rest.status, score: rest.score, results }),
        grade_withheld: withheld,
        grade_withheld_text: withheld ? ungradedBadgeText() : null,
      };
    });

    return NextResponse.json({
      scans: shown,
      customer: customers[0] || null,
    });
  } catch (err) {
    // DB not available — return empty rather than crashing
    const message = err instanceof Error ? err.message : "Database unavailable";
    if (message.includes("DATABASE_URL")) {
      return NextResponse.json({
        scans: [],
        customer: null,
        note: "Database not configured yet.",
      });
    }
    return NextResponse.json({ error: "Failed to fetch scans" }, { status: 500 });
  }
}
