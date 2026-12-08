/**
 * WordPress site scan endpoint.
 *
 * Customer pastes a URL on /wp; this endpoint runs the WP-flavoured
 * module suite against that URL (HTTP probes, no auth required) and
 * returns a plain-language report.
 *
 * Flow:
 *   1. Validate the URL (must be http/https, reachable, looks like a website)
 *   2. Build a "wp-scan" tier context — sets targetUrl in the config so the
 *      WP-specific modules know what to probe
 *   3. Run the suite via the CLI engine runner (closes the 91-vs-22 gap)
 *   4. Translate findings into plain-language WP-owner copy
 *   5. Return JSON suitable for the /wp landing page to render
 *
 * Free preview behaviour: by default returns only the top 3 highest-severity
 * findings, plus a `paywall: { remainingCount }` field. The full report is
 * returned only when checkFullReportAccessState (full-report-auth.ts) grants
 * it: an admin request, or a Stripe Checkout Session that Stripe itself reports
 * as paid (the WordPress Health Check, `wp_health` in checkout-tiers.ts). An
 * unpaid session or an unreadable Stripe answer is denied or not checked, never
 * granted. Checkout answers 503 while GATETEST_SALES_PAUSED is not "0".
 *
 * No account needed. No git access. Just a URL → report. An optional
 * per-request `auth: { headers, cookie }` (GT-F.43, validated by
 * web-scan-auth.js exactly as /api/web/scan does) lets the crawl reach pages
 * behind a login; it is never stored, logged or echoed.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { checkFullReportAccessState } from "@/app/lib/full-report-auth";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { paymentNotCheckedBody, PAYMENT_NOT_CHECKED_HEADERS } = require("@/app/lib/payment-not-checked.js");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolveAndValidateUrl } = require("@/app/lib/ssrf-guard") as {
  resolveAndValidateUrl: (input: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
};
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { publicError } from "@/app/lib/api-error";

// GT-F.43: the per-request session auth validator, ONE definition imported by
// all four hosted URL-scan routes (web + wp, JSON + stream).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sanitizeAuth } = require("@/app/lib/web-scan-auth") as {
  sanitizeAuth: (auth: unknown) => { headers?: Record<string, string>; cookie?: string } | { error: string } | null;
};

const _wpScanLimiter = dbLimiter({ namespace: "wp-scan", preset: "webScan", failMode: "open" });

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60; // WP scans are HTTP-probe-bound; 60s is plenty
const MAX_BODY_BYTES = 128 * 1024; // Covers max web-scan-auth (10 x 4 KiB headers + 4 KiB cookie + URL) with >2x headroom

async function readBoundedFormUrl(
  req: NextRequest,
  contentType: string,
  maxBytes: number,
): Promise<{ ok: true; url: string } | { ok: false; status: 400 | 413 }> {
  const clHeader = req.headers?.get?.("content-length");
  if (clHeader !== null && clHeader !== undefined && clHeader !== "") {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413 };
  }
  try {
    if (req.body && typeof req.body.getReader === "function") {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* error-ok: stream may already be closed */ }
          return { ok: false, status: 413 };
        }
        chunks.push(value);
      }
      const all = new Uint8Array(total);
      let at = 0;
      for (const c of chunks) { all.set(c, at); at += c.byteLength; }
      const bounded = new Request("http://localhost/api/wp/scan", {
        method: "POST",
        headers: { "content-type": contentType || "application/x-www-form-urlencoded" },
        body: all,
      });
      const form = await bounded.formData();
      return { ok: true, url: String(form.get("url") || "") };
    }
    const form = await req.formData();
    return { ok: true, url: String(form.get("url") || "") };
  } catch {
    return { ok: false, status: 400 };
  }
}

interface WpScanRequest {
  url?: string;
  fullReport?: boolean; // true once payment captured; defaults to preview
  sessionId?: string;
  /**
   * Optional session auth so the crawl can reach pages behind a login
   * (GT-F.43; validated by web-scan-auth.js, the same as /api/web/scan).
   * Per-request only: never stored, never logged, never echoed back.
   */
  auth?: { headers?: Record<string, string>; cookie?: string };
}

export async function POST(req: NextRequest) {
  const _rlWpScan = await _wpScanLimiter.guard(req);
  if (!_rlWpScan.allowed) {
    return NextResponse.json(_rlWpScan.body, {
      status: _rlWpScan.status ?? 429,
      headers: _rlWpScan.headers as Record<string, string>,
    });
  }

  // Support both JSON body (XHR from React) and form submission (the
  // landing page's <form action="/api/wp/scan" method="POST">).
  let url: string | undefined;
  let fullReport = false;
  let body: WpScanRequest = {};

  const contentType = req.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
    if (!read.ok) {
      return NextResponse.json(
        { error: read.status === 413 ? "Request body too large" : "Invalid JSON body" },
        { status: read.status }
      );
    }
    body = read.body as WpScanRequest;
    url = body.url;
  } else {
    const formRead = await readBoundedFormUrl(req, contentType, MAX_BODY_BYTES);
    if (!formRead.ok) {
      return NextResponse.json(
        { error: formRead.status === 413 ? "Request body too large" : "Invalid form body" },
        { status: formRead.status }
      );
    }
    url = formRead.url;
  }

  // Server-side authority on fullReport — NEVER trust body.fullReport.
  // See full-report-auth.ts.
  const access = await checkFullReportAccessState(req, body);
  // A payment lookup that could not be made is NOT "unpaid": answer 503 (never the
  // preview, never 402/403), with nothing paid in the body, and let the client retry.
  if (access.access === "not_checked") {
    return NextResponse.json(paymentNotCheckedBody(), { status: 503, headers: PAYMENT_NOT_CHECKED_HEADERS });
  }
  fullReport = access.access === "granted";

  const sanitizedAuth = sanitizeAuth(body.auth);
  if (sanitizedAuth && "error" in sanitizedAuth) {
    return NextResponse.json({ error: sanitizedAuth.error }, { status: 400 });
  }

  const validated = await resolveAndValidateUrl(url || "");
  if (!validated.ok) {
    return NextResponse.json(
      {
        error:
          "Please paste a valid public WordPress site URL (e.g. https://yoursite.com). " +
          "Localhost and internal addresses are blocked.",
      },
      { status: 400 }
    );
  }
  const parsed = validated.url;

  const targetUrl = `${parsed.protocol}//${parsed.host}`;

  // WP scans probe a live URL — no fileContents needed. We invoke the
  // CLI engine directly here (rather than going through cli-engine-runner)
  // so we can inject targetUrl into the runtime config that the WP
  // modules read. cli-engine-runner doesn't yet support a config-override
  // shape; can be unified once we have a clear pattern across both flows.
  //
  // turbopackIgnore: the CLI engine eventually loads src/core/registry.js
  // which does dynamic require()s of every module file. Turbopack tries
  // to enumerate all possible targets at build time and crashes. The
  // comment tells Turbopack to skip tracing through this boundary;
  // Node-at-runtime resolves normally.
  //
  // Resolved via engine-entry-resolver.js, NOT a hardcoded relative path —
  // a relative require here resolves against the BUNDLED chunk's location,
  // not this source file's, so a fixed `../../../../../src/index.js`
  // 404s everywhere (confirmed live 2026-07-01: gatetest.ai/api/wp/scan
  // 500'd on every request). outputFileTracingIncludes in next.config.ts
  // is what makes src/** actually present in the deployed bundle.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pathMod = require("path") as typeof import("path");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { resolveEngineEntry } = require("@/app/lib/engine-entry-resolver.js") as {
    resolveEngineEntry: () => string;
  };
  const engineEntry = resolveEngineEntry();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { GateTest } = require(/* turbopackIgnore: true */ engineEntry) as {
    GateTest: new (root: string, opts?: Record<string, unknown>) => {
      init: () => { runSuite: (name: string) => Promise<unknown> };
      runSuite: (name: string) => Promise<unknown>;
      registry: { list: () => string[] };
      config: { set?: (key: string, value: unknown) => void; data?: Record<string, unknown> };
    };
  };

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require("fs") as typeof import("fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require("os") as typeof import("os");

  const workspace = fs.mkdtempSync(pathMod.join(os.tmpdir(), "wp-scan-"));
  const startTime = Date.now();

  // Pre-empt the engine setting process.exitCode = 1 if any module fails.
  const previousExitCode = process.exitCode;

  let summary: unknown;
  let wpScanOptions: unknown = null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { applyWpHostedSiteUrl, buildWpScanResult } = require("@/app/wp/wp-scan-state") as {
    applyWpHostedSiteUrl: (gt: unknown, targetUrl: string) => Record<string, unknown>;
    buildWpScanResult: (args: { summary: unknown; fullReport: boolean; authenticatedScan: boolean; wpScanOptions?: unknown; livePage: unknown }) => Record<string, unknown>;
  };

  // ONE shared fetch (issue #643) and ONE shared definition (issue #681
  // item 1 / #695) of how it's wired onto the engine —
  // `website/app/lib/live-scan-config.js` — now used by ALL FOUR hosted
  // scan routes, not just the two web ones. Before this fix this route
  // built its own config wiring by hand and never fetched the page once
  // for webHeaders/seo/accessibility/cookieSecurity to read via
  // `config.livePage`, so those modules reported not-checked on a wp scan
  // where the equivalent web scan of the same URL had them checked.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { applyLiveScanConfig } = require("@/app/lib/live-scan-config") as {
    applyLiveScanConfig: (
      gt: { config: ({ set?: (k: string, v: unknown) => void; data?: Record<string, unknown> } & Record<string, unknown>) | undefined | null },
      args: { targetUrl: string; livePage?: { url: string; status: number; headers: Headers; html: string } | null; sanitizedAuth?: { headers?: Record<string, string>; cookie?: string } | null }
    ) => void;
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { fetchLivePageUnderDeadline } = require("@/app/lib/live-scan-deadline") as {
    fetchLivePageUnderDeadline: (targetUrl: string, opts?: { deadline?: unknown; budgetMs?: number; timeoutMs?: number }) => Promise<{ url: string; status: number; headers: Headers; html: string } | null>;
  };
  const livePage = await fetchLivePageUnderDeadline(targetUrl);

  try {
    // GT-3.7: hosted mode, same switch as cli-engine-runner.js.
    // GT-F.108: a live site anyone can submit is not ours; never honour committed softening (GT-F.93, GT-F.105).
    const gt = new GateTest(workspace, { silent: true, hosted: true, trust: "untrusted" });
    gt.init();
    applyLiveScanConfig(gt, { targetUrl, livePage, sanitizedAuth });
    // GT-F.265 / KI 203: wire validated wpUrl/siteUrl once and call runSuite("wp")
    // directly without re-running gt.init(), which previously risked resetting state.
    wpScanOptions = applyWpHostedSiteUrl(gt, targetUrl);
    summary = await gt.runSuite("wp");
  } catch (err) {
    process.exitCode = previousExitCode;
    // Best-effort cleanup
    try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* error-ok — temp workspace cleanup; a leftover dir cannot change the scan result */ }
    return NextResponse.json(
      publicError(err, "scan_failed", "wp scan"),
      { status: 500 }
    );
  } finally {
    process.exitCode = previousExitCode;
    try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* error-ok — temp workspace cleanup; a leftover dir cannot change the scan result */ }
  }

  // ONE three-state builder shared with the stream route (wp-scan-state.js):
  // findings, what could not be checked and why, an overall verdict, and the
  // paywall state (open or paused). Passing checks are no longer discarded
  // blindly: a "not checked" result arrives as a passing info check.
  return NextResponse.json({
    targetUrl,
    scannedAt: new Date().toISOString(),
    duration: Date.now() - startTime,
    ...buildWpScanResult({ summary, fullReport, authenticatedScan: Boolean(sanitizedAuth), wpScanOptions, livePage }),
  });
}

export async function GET() {
  return NextResponse.json(
    {
      hint: "POST a JSON body { url: 'https://yoursite.com' } or submit the /wp landing form.",
    },
    { status: 405 }
  );
}
