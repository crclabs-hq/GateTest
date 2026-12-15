import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { headers } from "next/headers";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import "./globals.css";
import { ChatWidget } from "./components/ChatWidget";
import { ConsentBanner } from "./components/ConsentBanner";
import { readSalesState } from "./lib/sales-state";
import { SiteHeader, SiteFooter } from "./components/SiteChrome";
import { organizationSchema, webSiteSchema, jsonLd } from "./lib/seo/schema";
import { SITE_URL } from "./lib/site-url";
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES, HOSTED_QUICK_TIER_MODULES } from "@/app/lib/module-count";

// Self-hosted type (DESIGN.md section 3): Schibsted Grotesk for everything
// read as prose, Geist Mono for code, paths and columns of data. Weights 400
// to 600 only. Files live in website/public/fonts; nothing is fetched from a
// font host at build or at run time (tests/website-no-network-fonts.test.js).
const sansFont = localFont({
  src: "../public/fonts/schibsted-grotesk-latin-400-600.woff2",
  weight: "400 600",
  style: "normal",
  variable: "--font-sans",
  display: "swap",
});

// The display face is the same family: headings differ by weight and
// tracking, not by a second typeface.
const displayFont = localFont({
  src: "../public/fonts/schibsted-grotesk-latin-400-600.woff2",
  weight: "400 600",
  style: "normal",
  variable: "--font-display",
  display: "swap",
});

const monoFont = localFont({
  src: "../public/fonts/geist-mono-latin.woff2",
  weight: "100 900",
  style: "normal",
  variable: "--font-mono",
  display: "swap",
});

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  // The navy ground (--ground in globals.css). A meta value cannot read a
  // CSS variable, so it is the one place the value is typed twice.
  themeColor: "#040b22",
  colorScheme: "dark",
};

export const metadata: Metadata = {
  // Every relative `canonical` and `openGraph.url` in the app resolves
  // against this. Page-level metadata must use relative paths ("/compare/snyk")
  // so a domain move stays a one-variable change.
  metadataBase: new URL(SITE_URL),
  title: "GateTest — CI quality gate for AI-written code",
  description:
    `${TOTAL_MODULES} deterministic checks in one CI gate. Fails on the diff, not the backlog. Precision published on pinned third-party repos. Optional fix PR with a regression test. Pay per run.`,
  keywords: [
    "QA",
    "testing",
    "quality assurance",
    "AI testing",
    "security scanning",
    "accessibility",
    "performance",
    "visual regression",
    "CI/CD",
    "code quality",
    "mutation testing",
    "auto-fix",
    "code review",
    "AI fake-fix detector",
    "deterministic AST security gate",
    "offline air-gapped code scanner",
    "signed security attestation",
    "CycloneDX SBOM AIBOM VEX",
    "EU AI Act compliance code scanner",
    "WordPress security pre-submit validator",
    "M&A technical due diligence code audit",
    "static analysis",
    "OWASP",
    "WCAG",
    "SEO audit",
  ],
  openGraph: {
    title: "GateTest — CI quality gate for AI-written code",
    description:
      `${TOTAL_MODULES} modules scan your entire codebase. We find the bugs AND fix them. Pay per scan — subscriptions optional.`,
    url: "/",
    siteName: "GateTest",
    type: "website",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: "GateTest — CI quality gate for AI-written code",
    description:
      `${TOTAL_MODULES} modules scan your entire codebase. We find the bugs AND fix them. Pay per scan — subscriptions optional.`,
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  icons: {
    icon: [
      { url: "/favicon.ico", sizes: "any" },
      { url: "/icon.svg", type: "image/svg+xml" },
    ],
    apple: "/icon-180.png",
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // GT-10 (outside reviewer, 2026-09-26): script-src can no longer carry
  // 'unsafe-inline' (website/proxy.ts + app/lib/csp.js), so every
  // hand-written inline <script> below (the JSON-LD blocks) needs the same
  // per-request nonce Next.js already attaches to its own inline scripts. Reading `headers()` here opts the
  // whole tree into dynamic rendering, which per-request nonces require.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  // The public site is one dark theme: it never stamps data-theme and runs
  // no pre-hydration script, and neither does the operator console under
  // /admin (also dark only). suppressHydrationWarning stays on <html> for
  // attributes a browser extension may add before hydration; it covers
  // <html>'s own attributes, not its children.
  return (
    <html lang="en" className={`h-full antialiased ${sansFont.variable} ${displayFont.variable} ${monoFont.variable}`} suppressHydrationWarning>
      <head>
        <link rel="manifest" href="/manifest.json" />
      </head>
      <body className="min-h-full flex flex-col">
        <script
          nonce={nonce}
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "SoftwareApplication",
              name: "GateTest",
              applicationCategory: "DeveloperApplication",
              operatingSystem: "Any",
              url: SITE_URL,
              description:
                `AI-powered QA platform that scans your entire codebase with ${TOTAL_MODULES} modules — security, supply chain, auth flaws, CI hardening, and more. Pay per scan via Stripe — one-time scan tiers, with optional Continuous and hosted MCP subscriptions.`,
              offers: offersWhenOpen([
                {
                  "@type": "Offer",
                  name: "Quick Scan",
                  price: schemaPrice("quick"),
                  priceCurrency: "USD",
                  description: `${HOSTED_QUICK_TIER_MODULES} modules: syntax, dependencies, secrets, code quality`,
                },
                {
                  "@type": "Offer",
                  name: "Full Scan",
                  price: schemaPrice("full"),
                  priceCurrency: "USD",
                  description:
                    `The ${HOSTED_FULL_SCAN_MODULES}-module repository suite of the ${TOTAL_MODULES}-module engine, including AI code review, security, supply chain, auth flaws, and more`,
                },
                {
                  "@type": "Offer",
                  name: "Scan + Fix",
                  price: schemaPrice("scan_fix"),
                  priceCurrency: "USD",
                  description:
                    `The ${HOSTED_FULL_SCAN_MODULES}-module repository suite plus an AI auto-fix pull request with regression tests, pair-review, and architecture annotations`,
                },
                {
                  "@type": "Offer",
                  name: "Forensic Scan",
                  price: schemaPrice("nuclear"),
                  priceCurrency: "USD",
                  description:
                    "Deep scan with per-finding AI diagnosis, cross-finding attack-chain correlation, auto-fix PR, pair-review, and an executive summary report",
                },
              ]),
            }),
          }}
        />
        <script
          nonce={nonce}
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLd(organizationSchema()) }}
        />
        <script
          nonce={nonce}
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: jsonLd(webSiteSchema()) }}
        />
        {/* One header and one footer for the whole site — pages never render
            their own (tests/site-shell.test.js). */}
        <SiteHeader />
        {/* min-w-0 matters here: this div is a flex item of an implicit
            column flex context, and a flex item's default min-width is
            "auto" — its content's min-content size — not 0. A page with any
            wide-but-unbreakable content deep inside (a 4-column table, a
            long unbroken token) can silently force this whole column wider
            than the viewport at 375px even though the page's own overflow-x
            guards are correct, because those guards only stop this element
            from growing past ITS OWN min-content, not past the viewport.
            min-w-0 makes it respect the actual available width instead. */}
        <div className="flex-1 flex flex-col min-w-0">{children}</div>
        <SiteFooter salesState={readSalesState()} />
        <ConsentBanner />
        <ChatWidget />
      </body>
    </html>
  );
}
