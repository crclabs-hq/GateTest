/**
 * Website URL Scan API — scans a live deployed URL without source code.
 *
 * POST /api/scan/url
 * Body: { url: string }
 *
 * Free scan — no GitHub account, no payment required.
 * Designed for non-technical users who just have a website URL.
 *
 * Returns: WebScanResult with plain-English findings + score 0-100.
 */

import { NextRequest, NextResponse } from "next/server";
import { readJsonBody } from "@/app/lib/json-body";
import { scanWebsite, type RenderShellVerdict } from "@/app/lib/website-scanner";
import { renderUrlInWorker, WEB_REQUEST_CONTEXT } from "../../../../../src/core/url-render-worker";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolveAndValidateUrl } = require("@/app/lib/ssrf-guard") as {
  resolveAndValidateUrl: (input: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
};
import { dbLimiter } from "@/app/lib/db-rate-limit";
const _urlScanLimiter = dbLimiter({ namespace: "scan-url", preset: "webScan", failMode: "open" });

export const maxDuration = 30;

const MAX_BODY_BYTES = 16 * 1024;

// auth-public — THE free scan funnel (app/scan/url/page.tsx). "No GitHub account,
// no payment required" is the product promise; adding auth closes the top of the
// funnel. Bounded by the SSRF guard below and the per-IP rate limiter above.
export async function POST(req: NextRequest) {
  const read = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES });
  if (!read.ok) {
    return NextResponse.json(
      read.status === 413
        ? { error: "Request body too large", code: "payload_too_large" }
        : { error: "Invalid request body", code: "invalid_request" },
      { status: read.status },
    );
  }
  const body = read.body as { url?: unknown };
  if (!body.url || typeof body.url !== "string") {
    return NextResponse.json({ error: "url is required", code: "url_required" }, { status: 400 });
  }
  const url = body.url.trim();

  if (!url) {
    return NextResponse.json({ error: "url must not be empty", code: "url_required" }, { status: 400 });
  }

  // Basic sanity — must be an http(s) URL or a bare domain
  if (
    !/^https?:\/\//i.test(url) &&
    !/^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z]{2,})+/.test(url)
  ) {
    return NextResponse.json(
      { error: "Please enter a website URL like https://example.com", code: "url_invalid" },
      { status: 400 }
    );
  }

  // SSRF: resolve the hostname and refuse private / reserved / metadata /
  // tailnet targets BEFORE any request leaves the box. This route used to
  // pass a regex-checked string straight to fetch(redirect:"follow") — an
  // unauthenticated internal port scanner (2026-08-18 audit).
  const validated = await resolveAndValidateUrl(url);
  if (!validated.ok) {
    return NextResponse.json(
      { error: "That URL cannot be scanned: it does not resolve to a public internet address", code: "url_unresolvable" },
      { status: 400 }
    );
  }
  const rl = await _urlScanLimiter.guard(req);
  if (!rl.allowed) {
    return NextResponse.json(rl.body || { error: "Too many scans — try again in a minute" }, { status: rl.status || 429, headers: rl.headers });
  }

  try {
    const runRenderGate = renderUrlInWorker as (args: {
      url: string;
      staticHtml: string;
      executionContext: string;
    }) => Promise<RenderShellVerdict>;
    const result = await scanWebsite(validated.url.toString(), {
      renderShell: (targetUrl, staticHtml) =>
        runRenderGate({ url: targetUrl, staticHtml, executionContext: WEB_REQUEST_CONTEXT }),
    });
    return NextResponse.json(result);
  } catch (err) {
    console.error("[api/scan/url] URL_SCAN_FAILED:", err instanceof Error ? err.message : String(err));
    return NextResponse.json(
      { error: "We could not scan that URL right now. Check the address is reachable and try again.", code: "scan_failed" },
      { status: 500 }
    );
  }
}
