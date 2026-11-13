/**
 * Pre-scan suite recommender.
 *
 * Customer pastes a URL. Before they pay or click Scan, this endpoint
 * probes the URL once, classifies the stack, and returns a "we
 * recommend X scan / Y tier because Z" suggestion. UI surfaces it so
 * customers don't have to know which scan is right.
 *
 * Single HTTP GET to the customer's URL. Same private-network blocklist
 * as the scan endpoints. No customer data persisted.
 */

import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 15;

interface RecommendRequest { url?: string }

// One definition of "public" (Doctrine 4): the shared SSRF guard resolves the name and refuses
// loopback, private, link-local, metadata, mesh and IPv6 equivalents. This route used to carry its own
// string-prefix blocklist that missed IPv6 and every non-dotted spelling of an address.
const { resolveAndValidateUrl } = require("@/app/lib/ssrf-guard") as {
  resolveAndValidateUrl: (input: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
};

async function parseUrl(input: string): Promise<URL | null> {
  if (!input || typeof input !== "string") return null;
  const checked = await resolveAndValidateUrl(input);
  return checked.ok ? checked.url : null;
}

// auth-public — pre-scan stack detection behind the homepage Hero and /web, /wp.
// It runs before the visitor has any account or payment, which is the point.
export async function POST(req: NextRequest) {
  let body: RecommendRequest;
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = await parseUrl(body.url || "");
  if (!parsed) {
    return NextResponse.json({
      error: "Please paste a valid public URL. Localhost and internal addresses are blocked.",
    }, { status: 400 });
  }
  const targetUrl = `${parsed.protocol}//${parsed.host}`;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { detectStackForUrl } = require("@/app/lib/url-stack-detector") as {
    detectStackForUrl: (u: string) => Promise<
      | { ok: true; profile: Record<string, unknown>; probe: { status: number; responseMs: number; finalUrl: string; redirected: boolean } }
      | { ok: false; error: string }
    >;
  };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { recommendForProfile } = require("@/app/lib/suite-recommender") as {
    recommendForProfile: (opts: { profile: Record<string, unknown> }) => {
      suite: 'web' | 'wp';
      tier: 'quick' | 'full' | 'scan_fix' | 'nuclear';
      emphasis: string[];
      reasoning: string[];
      ctaUrl: string;
      suiteDescription: string;
      tierDescription: string;
      priceUsd: number;
    };
  };

  const detection = await detectStackForUrl(targetUrl);
  if (!detection.ok) {
    return NextResponse.json({
      targetUrl,
      detected: null,
      recommendation: {
        // Safe fallback when we can't probe (e.g. Cloudflare blocked us)
        suite: "web",
        tier: "quick",
        emphasis: ["webHeaders", "tlsSecurity"],
        reasoning: ["Couldn't probe the URL — recommending the generic web Quick scan as a safe starting point."],
        ctaUrl: "/api/checkout?tier=quick",
        suiteDescription: "Generic web suite",
        tierDescription: "Top issues from a 4-module scan (scan-only, no auto-fix)",
        priceUsd: 29,
      },
      error: detection.error,
    }, { status: 200 });
  }

  const recommendation = recommendForProfile({ profile: detection.profile });

  return NextResponse.json({
    targetUrl,
    detected: detection.profile,
    probe: detection.probe,
    recommendation,
  }, { status: 200 });
}

export async function GET() {
  return NextResponse.json(
    { hint: "POST { url: 'https://yoursite.com' } to get a pre-scan recommendation." },
    { status: 405 }
  );
}
