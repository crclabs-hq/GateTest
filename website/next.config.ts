import type { NextConfig } from "next";
import path from "node:path";
import { LEGACY_SITE_HOSTS } from "./app/lib/legacy-site-hosts.js";

// Treat the REPO root (one level above this file) as the build / tracing
// root so `@lib/*` aliases that point at `../lib/*` resolve correctly.
// Vercel does this implicitly via outputFileTracingRoot=/vercel/path0
// but GitHub Actions and local builds need it set explicitly here or
// Turbopack throws "Module not found: Can't resolve '@lib/*'" for every
// API route that uses the shared helpers.
const repoRoot = path.resolve(import.meta.dirname, "..");

// Routes that `require(/* turbopackIgnore: true */ ...)` the CLI engine at
// `../src/index.js` (web/scan, wp/scan, their /stream twins, and
// cli-engine-runner.js used by /api/scan/run). turbopackIgnore tells
// Turbopack to skip STATIC ANALYSIS of that require (needed — the CLI
// engine's registry.js does its own dynamic requires that would otherwise
// crash the build) but that same flag hides the dependency from Next's
// automatic file tracer, so `src/**` never made it into these routes'
// deployed serverless bundles. Confirmed live 2026-07-01: all 4 web/wp
// scan endpoints 500'd in production ("Cannot find module '../src/index.js'")
// and /api/scan/run silently fell back to the lighter runTier path on every
// paid Full/Scan+Fix/Forensic scan. This explicit include is the standard
// Next.js fix for a statically-invisible monorepo require.
const CLI_ENGINE_ROUTES = [
  "/api/web/scan/route",
  "/api/web/scan/stream/route",
  "/api/wp/scan/route",
  "/api/wp/scan/stream/route",
  "/api/wp/presubmit/route",
  "/api/scan/run/route",
];

// The hosted engine runs on a worker thread (cli-engine-runner.js
// runFullEngineOffThread; ADR-010 interim step). The Worker loads
// app/lib/engine-thread.js by file path, which no tracer can see, and that
// file in turn requires cli-engine-runner.js and its siblings by plain Node
// require inside the thread. Every route that reaches runEngineForTier needs
// them (and the engine itself, src/**) in its deployed bundle. Under
// `next start` the whole tree is on disk and this list changes nothing; it is
// for `output: "standalone"`.
const ENGINE_THREAD_ROUTES = [
  ...CLI_ENGINE_ROUTES,
  "/api/scan/worker/tick/route",
  "/api/scan/preview/route",
  "/api/playground/scan/route",
  "/api/playground/scan/stream/route",
  "/api/v1/scan/route",
  "/api/stripe-webhook/route",
];
const ENGINE_THREAD_FILES = [
  "../src/**",
  "./app/lib/engine-thread.js",
  "./app/lib/engine-child.js",
  "./app/lib/cli-engine-runner.js",
  "./app/lib/engine-entry-resolver.js",
  "./app/lib/severity-map.js",
];

// The one public origin (CLAUDE.md THE DOMAIN: never a domain literal in
// runtime code). `www.` is not a second site: the proxy in front of the box
// forwards both hosts to this process, so the redirect has to live here.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DEFAULT_SITE_URL } = require("./app/lib/site-url.js") as { DEFAULT_SITE_URL: string };

const siteOrigin = new URL(process.env.NEXT_PUBLIC_BASE_URL || DEFAULT_SITE_URL);

// URLs people guess that never existed here. Each target was checked live
// (200) on 2026-09-14 before the redirect was written. /support is a real
// page since the support agent (2026-10-25, app/support/page.tsx), so it is
// no longer redirected, and /contact goes there instead of the FAQ line.
const GUESSED_URLS: Array<{ source: string; destination: string; permanent: boolean }> = [
  { source: "/contact", destination: "/support", permanent: false },
  { source: "/terms", destination: "/legal/terms", permanent: true },
  { source: "/privacy", destination: "/legal/privacy", permanent: true },
  // /account and /account/notifications are real pages now (app/account/**).
  // They were redirected to /dashboard and /billing while they did not exist,
  // and a config redirect runs BEFORE the filesystem route, so the redirects
  // outlived the pages and hid them: a signed-in customer asking for
  // notification settings was shown "Manage your subscription".
];

// Sign-in with GitHub IS sign-up (#810), so the URLs a prospect types to
// register all go to /login. `statusCode: 301`, not `permanent: true`, because
// Next sends `permanent: true` as 308 and the ask was a 301.
const SIGNUP_URLS = ["/register", "/signup", "/sign-up"].map((source) => ({
  source,
  destination: "/login",
  statusCode: 301,
}));

// Redirect-only routes live here, not in a page.tsx that calls redirect().
// A statically prerendered page that redirects is served as its 307 PLUS the
// rendered Next.js error shell (`<html id="__next_error__">`, 16,518 bytes for
// /docs then — #812), which crawlers and monitors read as an error page. A config
// redirect is the same 307 with an empty body. Same targets as the pages they
// replaced: /scan
// was a primary CTA target with no page, and the Hall of Scans was retired
// 2026-09-10 (current numbers live on /precision).
const REDIRECT_ONLY_ROUTES: Array<{ source: string; destination: string; permanent: boolean }> = [
  { source: "/scan", destination: "/playground", permanent: false },
  { source: "/scans", destination: "/precision", permanent: false },
  // Parent paths with no page of their own (bug-hunt 2026-11-21, kept honest
  // by tests/parent-path-coverage.test.js). /github's children are the install
  // page and its post-install landing, so the entry point is the install page;
  // /connect holds one page, the Merjax door, which links the doors that work.
  { source: "/github", destination: "/github/setup", permanent: false },
  { source: "/connect", destination: "/connect/merjax", permanent: false },
  // /score/<owner> (a repo URL trimmed once) has no page; the score index is
  // where a visitor picks a repository (page lands with PR #9769).
  { source: "/score/:owner", destination: "/score", permanent: false },
  // The retired hn-launch screen (ADR-015 revision 7): bookmarks land on Launch, which answers with the console switch off or on (temporary: the target is final only once A08 lands).
  { source: "/admin/hn-launch", destination: "/admin/launch", permanent: false },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  // `.next/standalone` is what the Dockerfile ships. It is opt-in because
  // `next start` — how the systemd unit on the box runs the site — refuses
  // to serve a standalone build; the Dockerfile sets the flag, the box does
  // not. (Declared in website/.env.example like every other env read.)
  output: process.env.NEXT_OUTPUT_STANDALONE === "1" ? "standalone" : undefined,
  // The deploy builds into a staging directory (NEXT_DIST_DIR=.next-staging)
  // while the running server keeps serving .next, then swaps the two and
  // restarts. Building in place served HTTP 500 for every /_next/static
  // chunk for the length of the build, on every deploy (2026-10-04 crawl).
  // Unset (local dev, `next start`, CI), it is the default `.next`.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  outputFileTracingRoot: repoRoot,
  outputFileTracingIncludes: Object.fromEntries(
    ENGINE_THREAD_ROUTES.map((route) => [route, ENGINE_THREAD_FILES])
  ),
  turbopack: {
    root: repoRoot,
  },
  // Keep ssh2 (native bindings), typescript (runtime cross-fix-syntax-gate.js),
  // and undici (SSRF DNS-pinned dispatcher) external so Next.js traces them
  // from node_modules instead of bundling.
  serverExternalPackages: ["ssh2", "typescript", "undici"],
  async redirects() {
    return [
      {
        // www → apex, 301, path and query preserved.
        source: "/:path*",
        has: [{ type: "host", value: `www.${siteOrigin.host}` }],
        destination: `${siteOrigin.origin}/:path*`,
        permanent: true,
      },
      // Former domains (lib/legacy-site-hosts.js), apex and www →
      // the canonical origin, permanent, path and query preserved — the
      // badge URLs in customers' READMEs keep rendering. 308 keeps the
      // method, so an old API client's POST is not turned into a GET.
      ...LEGACY_SITE_HOSTS.flatMap((host) => [host, `www.${host}`]).map((host) => ({
        source: "/:path*",
        has: [{ type: "host" as const, value: host }],
        destination: `${siteOrigin.origin}/:path*`,
        permanent: true,
      })),
      // /preview reviewed the v2 homepage in isolation before launch
      // (issue #636); the owner approved it 2026-09-23 and it is now
      // promoted to / (issue #686 phase 3, website/app/page.tsx). Kept as a
      // permanent redirect rather than deleted outright — the link was
      // shared and bookmarked during the review period.
      { source: "/preview", destination: "/", permanent: true },
      // /regulation/soc2 sold a SOC 2 readiness angle GateTest does not
      // provide: a SOC 2 compliance scan is a separate future product, not
      // built or sold (Craig, 2026-10-01). The page was indexed, so it
      // redirects permanently to the regulation index instead of 404ing.
      { source: "/regulation/soc2", destination: "/regulation", permanent: true },
      ...GUESSED_URLS,
      ...SIGNUP_URLS,
      ...REDIRECT_ONLY_ROUTES,
    ];
  },
  async rewrites() {
    return [
      // /health and /healthz are the orchestrator-convention paths a load
      // balancer or uptime checker tries by default; the real liveness
      // route is /api/health (P2, outside reviewer 2026-09-26 — both 404'd
      // as HTML before this). A rewrite keeps the URL in the address bar
      // (unlike a redirect) and answers with the same JSON `/api/health`
      // already serves, in one request.
      { source: "/health", destination: "/api/health" },
      { source: "/healthz", destination: "/api/health" },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
          },
          // Content-Security-Policy is NOT set here (GT-10, outside reviewer
          // 2026-09-26): it needs a fresh nonce every request, which a
          // static `headers()` config can't generate. `website/proxy.ts`
          // sets it per request from the one CSP definition in
          // `app/lib/csp.js`; `tests/website-csp-nonce.test.js` is the
          // control pair proving script-src never regains 'unsafe-eval' /
          // 'unsafe-inline' in production.
          { key: "X-DNS-Prefetch-Control", value: "on" },
        ],
      },
    ];
  },
};

export default nextConfig;
