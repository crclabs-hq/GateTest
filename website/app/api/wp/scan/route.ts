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
 * findings, plus a `paywall: { remainingCount }` field. The full report
 * lands once payment is captured (Stripe wire-up follows).
 *
 * No account needed. No git access. Just a URL → report. An optional
 * per-request `auth: { headers, cookie }` (GT-F.43, validated by
 * web-scan-auth.js exactly as /api/web/scan does) lets the crawl reach pages
 * behind a login; it is never stored, logged or echoed.
 */

import { NextRequest, NextResponse } from "next/server";
import { checkFullReportAccessState } from "@/app/lib/full-report-auth";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { paymentNotCheckedBody, PAYMENT_NOT_CHECKED_HEADERS } = require("@/app/lib/payment-not-checked.js");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolveAndValidateUrl } = require("@/app/lib/ssrf-guard") as {
  resolveAndValidateUrl: (input: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
};
import { dbLimiter } from "@/app/lib/db-rate-limit";

// GT-F.43: the per-request session auth validator, ONE definition imported by
// all four hosted URL-scan routes (web + wp, JSON + stream).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { sanitizeAuth } = require("@/app/lib/web-scan-auth") as {
  sanitizeAuth: (auth: unknown) => { headers?: Record<string, string>; cookie?: string } | { error: string } | null;
};

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { safeErrorMessage } = require("@/app/lib/not-checked-reason") as { safeErrorMessage: (err: unknown, where: string) => string };

const _wpScanLimiter = dbLimiter({ namespace: "wp-scan", preset: "webScan", failMode: "open" });

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60; // WP scans are HTTP-probe-bound; 60s is plenty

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
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    url = body.url;
  } else {
    const form = await req.formData();
    url = String(form.get("url") || "");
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
    // wpUrl is a WP-module-only fallback (src/modules/wp-*.js reads
    // config.targetUrl first, config.wpUrl second) kept for back-compat;
    // applyLiveScanConfig itself only knows about targetUrl/webUrl/livePage.
    if (gt.config && typeof (gt.config as { set?: (k: string, v: unknown) => void }).set === "function") {
      (gt.config as { set: (k: string, v: unknown) => void }).set("wpUrl", targetUrl);
    } else if (gt.config && (gt.config as { data?: Record<string, unknown> }).data) {
      (gt.config as { data: Record<string, unknown> }).data.wpUrl = targetUrl;
    }
    summary = await gt.init().runSuite("wp");
  } catch (err) {
    process.exitCode = previousExitCode;
    // Best-effort cleanup
    try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* error-ok — temp workspace cleanup; a leftover dir cannot change the scan result */ }
    return NextResponse.json(
      { error: safeErrorMessage(err, "wp-scan") },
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
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { buildWpScanResult, looksLikeWordPress } = require("@/app/wp/wp-scan-state") as {
    buildWpScanResult: (args: { summary: unknown; fullReport: boolean; authenticatedScan: boolean; siteIsWordPress?: boolean | null }) => Record<string, unknown>;
    looksLikeWordPress: (livePage: unknown) => boolean | null;
  };

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { withShareLink } = require("@/app/lib/web-scan-share") as {
    withShareLink: (result: Record<string, unknown>, origin: string, surface?: string) => Record<string, unknown>;
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { siteUrl } = require("@/app/lib/site-url") as { siteUrl: (path?: string) => string };
  const scanned = Object.freeze({
    targetUrl,
    scannedAt: new Date().toISOString(),
    duration: Date.now() - startTime,
    ...buildWpScanResult({ summary, fullReport, authenticatedScan: Boolean(sanitizedAuth), siteIsWordPress: looksLikeWordPress(livePage) }),
  });
  return NextResponse.json(withShareLink(scanned, siteUrl(), "wp"));
}

export async function GET() {
  return NextResponse.json(
    {
      hint: "POST a JSON body { url: 'https://yoursite.com' } or submit the /wp landing form.",
    },
    { status: 405 }
  );
}
