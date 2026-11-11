/**
 * Composite readiness — GET /api/health/deep (issue #809)
 *
 * The neighbours answer a different question each:
 *   - /api/health          bare liveness for the container HEALTHCHECK — a
 *                          constant body, by design; it must never touch a
 *                          dependency or the orchestrator restarts a healthy
 *                          web process when the database blips.
 *   - /api/v1/health       the locked partner liveness shape.
 *   - /api/status          operator readiness: variable names (gated).
 *   - /api/status/public   the customer status page in machine form.
 * None of them could go red through a dead database, a silent queue or a
 * rejected AI key (the AlecRae page of 2026-09-28: a monitor read green
 * through all three). This one can: five sub-checks — db, queue, ai, mail,
 * runtime — each with a status, its latency and a reason; overall
 * `ok` / `status`; HTTP 503 when a REQUIRED check is down, 200 otherwise.
 * `ok` is true only when `status` is "ok" — a degraded verdict answers 200
 * with `ok: false` (production read `ok:true` while degraded with queue and
 * ai failing, 2026-10-07, so a monitor reading `.ok` saw green).
 * The verdict rules live in app/lib/health-composite.js (pure, tested);
 * this file only gathers the readings.
 *
 * What it never does: a live paid AI call (the `ai` reading is the last
 * successful call the usage ledger recorded); an e-mail send (the mail
 * provider is asked a read-only question); a hang (every probe runs under
 * its own ceiling, in parallel, so the answer arrives in about 2.5 s
 * worst case). Unauthenticated, so the body carries sub-check NAMES only:
 * no env var name, hostname, URL, provider or error text — every reason
 * passes the same leak guard /status uses.
 *
 * Cached 30 s (Next's data cache, the same mechanism /api/status/public
 * uses) so a monitor polling every few seconds does not multiply the
 * database reads.
 */

import { NextResponse } from "next/server";
import { getCheckResults, composeHealth, httpStatusOf, HEALTH_TTL_SECONDS } from "@/app/lib/health-deep";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const TTL = HEALTH_TTL_SECONDS;
const HEADERS = {
  "cache-control": `public, max-age=${TTL}, s-maxage=${TTL}`,
  "access-control-allow-origin": "*",
};

// auth-public — a readiness verdict a customer's monitor polls: sub-check
// names, statuses, latencies and templated reasons only. No env var name,
// hostname, provider or error text can appear in it (redactIfLeaky).
export async function GET(): Promise<NextResponse> {
  let results: Record<string, unknown> = {};
  try {
    results = await getCheckResults();
  } catch {
    // Every probe is guarded, so this is the cache layer failing: the
    // composer reports each check as unknown rather than answering 500.
  }
  const verdict = composeHealth(results);
  return NextResponse.json(verdict, { status: httpStatusOf(verdict), headers: HEADERS });
}
