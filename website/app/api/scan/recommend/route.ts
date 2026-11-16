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
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { readJsonBody } from "@/app/lib/json-body";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 15;

const MAX_URL_LENGTH = 2048;

// One definition of "public" (Doctrine 4): the shared SSRF guard resolves the name and refuses
// loopback, private, link-local, metadata, mesh and IPv6 equivalents. This route used to carry its own
// string-prefix blocklist that missed IPv6 and every non-dotted spelling of an address.
const { resolveAndValidateUrl } = require("@/app/lib/ssrf-guard") as {
  resolveAndValidateUrl: (input: string) => Promise<{ ok: true; url: URL } | { ok: false; reason: string }>;
};

// The same per-IP limiter the sibling probe routes use (scan/url, scan/server, scan/nuclear).
const _recommendLimiter = dbLimiter({ namespace: "scan-recommend", preset: "publicApi", failMode: "open" });

// The one home of the tier price and description (the recommender's own table).
const { TIER_DESCRIPTIONS } = require("@/app/lib/suite-recommender") as {
  TIER_DESCRIPTIONS: Record<"quick", { priceUsd: number; description: string }>;
};

async function parseUrl(input: string): Promise<URL | null> {
  if (!input || typeof input !== "string") return null;
  const checked = await resolveAndValidateUrl(input);
  return checked.ok ? checked.url : null;
}

// auth-public — pre-scan stack detection behind the homepage Hero and /web, /wp.
// It runs before the visitor has any account or payment, which is the point.
export async function POST(req: NextRequest) {
  // The limiter runs before any DNS or network work: this route makes an outbound request to a
  // caller-supplied URL, and was the only public probe without one.
  const rl = await _recommendLimiter.guard(req);
  if (!rl.allowed) {
    return NextResponse.json(rl.body || { error: "Too many requests, try again in a minute" }, { status: rl.status || 429, headers: rl.headers });
  }
  const read = await readJsonBody(req);
  if (!read.ok) return NextResponse.json({ error: read.error }, { status: read.status });
  const body = read.body;
  const rawUrl = body.url;
  const parsed = typeof rawUrl === "string" && rawUrl.length <= MAX_URL_LENGTH ? await parseUrl(rawUrl) : null;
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
        tierDescription: TIER_DESCRIPTIONS.quick.description,
        priceUsd: TIER_DESCRIPTIONS.quick.priceUsd,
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
