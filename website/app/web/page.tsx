// Generic web URL scan landing — lives at /web. Twin of /wp but
// for any public site (not just WordPress).
//
// Voice: plain English for non-technical site owners + technical voice
// where it differentiates (live browser checks, hydration mismatch
// detection, real CSP violation capture).

import Link from "next/link";
import { UrlScanFlow } from "@/app/components/UrlScanFlow";
import FocusScanButton from "@/app/components/FocusScanButton";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import siteStats from "../data/site-stats.json";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { siteUrl } from "@/app/lib/site-url";
import { SalesClosedNote, SalesGate } from "@/app/components/SalesGate";

export const metadata = {
  alternates: { canonical: siteUrl("/web") },
  title: "GateTest — Live Website Health Check, Security + Runtime Audit",
  description:
    "Paste any URL for a live HTTPS, TLS, security-header, cookie, accessibility, and SEO audit. Plain-English fixes, 0-100 health score, and zero signup.",
};

export default function WebLanding() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "Websites" }]}
      hero={{
        scene: "web",
        badge: "For any website",
        title: "What's actually wrong with your website?",
        lede: "Most scanners only check what your server says it does. We probe your live site (security headers, TLS, cookies, accessibility, SEO, broken links, page weight) and tell you what is wrong, with one 0-100 score and plain-English fixes.",
        audience: "site owners and the developers they hand the report to. The real-browser pass runs only when a browser worker is available; when it cannot run, the report says so.",
        primaryNode: <FocusScanButton className="btn-cta">Scan my site</FocusScanButton>,
        secondary: { label: "What we look for", href: "#looks" },
        buy: { tier: "web_scan", label: "Unlock the full report" },
        visual: (
          <div id="scan" className="mk-visual mk-glass" style={{ padding: "clamp(16px, 2vw, 28px)" }}>
            <UrlScanFlow
              suite="web"
              endpoint="/api/web/scan"
              streamEndpoint="/api/web/scan/stream"
              recommendEndpoint="/api/scan/recommend"
            />
          </div>
        ),
      }}
      proof={{
        figures: [
          { value: siteStats.suites.web, label: "modules in the live-site suite" },
          { value: "0-100", label: "one health score, with the three fixes that move it most" },
          { value: "0", label: "accounts needed for the free preview" },
        ],
        source: <>The suite size comes from the engine&apos;s suite table (site-stats.json), out of the {TOTAL_MODULES}-module engine.</>,
      }}
      faq={[
        { q: "What does the free preview show?", a: "The top three highest-signal issues, your 0-100 health score and a plain-English summary. No signup." },
        { q: "Does it run a real browser?", a: "The real-browser pass (JavaScript errors, hydration mismatches, CSP violations) runs only when a browser worker is available. When it cannot run, the report says so instead of reporting a pass." },
        { q: "Is there a WordPress-specific scan?", a: "Yes, on the WordPress page, which pairs live URL checks with plugin pre-submit validation and offline PHP AST agency packs." },
        { q: "How does GateTest avoid repetitive site-scan noise?", a: "Shared layout templates and response headers often repeat one underlying defect across every route. GateTest groups duplicate findings into root-cause clusters ranked by impact so engineering teams fix the source once." },
        { q: "What does NOT CHECKED mean in a live website report?", a: "GateTest follows three-state honesty: PASSED, BLOCKED, or NOT CHECKED. If a target blocks a probe, times out, or a browser worker is unavailable, that check is explicitly recorded as NOT CHECKED instead of being counted as clean." },
        { q: "Can I combine live website checks with source-code and compliance gates?", a: "Yes. Pair this live URL audit with the free repository Playground, local CLI suites, or signed OWASP Top 10 and CIS Controls v8 evidence packs for full pre-merge and post-deploy verification." },
      ]}
      closing={{
        title: "Ready when you are.",
        body: "Paste a URL and read the report.",
        primaryNode: <FocusScanButton className="btn-cta">Scan my site</FocusScanButton>,
        secondary: { label: "WordPress scan", href: "/wp" },
        buy: { tier: "web_scan", label: "Unlock the full report" },
      }}
    >
      <Block id="looks" title="What we look for" lede="Live probes run against your site on every scan. The checks marked browser pass need a browser worker, and the report says when they did not run.">
        <div className="mk-grid">
          {PAINKILLERS.map(({ title, pain, what, browserPass }) => (
            <div key={title} className="mk-glass mk-card">
              <h3>{title}{browserPass && <span className="mk-badge" style={{ marginLeft: 10, marginBottom: 0, fontSize: 12.5, padding: "2px 10px" }}>browser pass · when a worker is available</span>}</h3>
              <p><b style={{ color: "var(--ink)" }}>Why it matters: </b>{pain}</p>
              <p style={{ marginTop: 10 }}><b style={{ color: "var(--ink)" }}>What we check: </b>{what}</p>
            </div>
          ))}
        </div>
      </Block>

      <Block title="Cluster-first, noise-last" lede="Built for site owners, release engineers, and security teams verifying live production deployments alongside source code.">
        <p className="mk-prose">
          One root cause often shows up on many pages, so a site scan can return the same finding over and over. We collapse those into root-cause clusters ranked highest-signal first and score the site 0-100, so the list you read is the fixes to make, not the same fix repeated.
        </p>
        <div className="mk-glass mk-feat" data-cols="3" style={{ marginTop: 24 }}>
          {WORKFLOW_LINKS.map((item) => (
            <div key={item.title}>
              <h3>{item.title}</h3>
              <p>{item.body}</p>
              <Link href={item.href} className="mk-more">{item.cta}</Link>
            </div>
          ))}
        </div>
      </Block>

      {/* Prices are a paid prompt: shown only while sales are open. Paused,
          the free preview stays described and nothing is offered for sale. */}
      <SalesGate
        closed={
          <Block title="What the free preview gives you">
            <p className="mk-prose">The top three highest-signal issues, your 0-100 Health Score and a plain-English summary. No signup.</p>
            <SalesClosedNote />
          </Block>
        }
      >
        <Block title="Honest pricing" lede="Pay per scan. No subscription required for the one-shot.">
          <div className="mk-grid">
            {TIERS.map((tier) => (
              <div key={tier.name} className="mk-glass mk-card">
                <h3>{tier.name}</h3>
                <p><b style={{ color: "var(--ink)", fontSize: 28 }}>{tier.price}</b> / {tier.cadence}</p>
                <ul className="mk-prose" style={{ paddingLeft: "1.1em", marginTop: 14, fontSize: 15.5 }}>
                  {tier.includes.map((line) => <li key={line}>{line}</li>)}
                </ul>
              </div>
            ))}
          </div>
        </Block>
      </SalesGate>
    </MarketingPage>
  );
}

const PAINKILLERS: { title: string; pain: string; what: string; browserPass?: boolean }[] = [
  {
    title: "Live JavaScript errors",
    pain: "Your visitors see a half-loaded page. Search and forms silently break. Static probes can't see this — only a real browser can.",
    what: "Uncaught page errors, unhandled promise rejections, console.error spam during initial load.",
    browserPass: true,
  },
  {
    title: "Hydration mismatches",
    pain: "React/Next.js/Vue/Nuxt sites can render server HTML that doesn't match the client tree. Users see flicker or a blank UI for seconds before interactivity arrives.",
    what: "Console output captured by a real Chromium for hydration / SSR-mismatch / minified React error markers.",
    browserPass: true,
  },
  {
    title: "Broken or blocked network resources",
    pain: "A 404 on a critical script kills features silently. A blocked CDN call breaks search or checkout. Real users feel it; uptime monitors don't.",
    what: "Every script, image, font, stylesheet, and fetch() call that fires during page load — fail status or DNS / refused / timeout reasons.",
    browserPass: true,
  },
  {
    title: "Content Security Policy violations",
    pain: "A live browser blocked your own scripts or third-party assets. Either your CSP is too strict for your own code, or an analytics provider is breaking.",
    what: "Every CSP report-uri-style violation reported during the page session.",
    browserPass: true,
  },
  {
    title: "Mixed content (HTTPS+HTTP)",
    pain: "Modern browsers refuse to load HTTP assets from an HTTPS page. Images vanish, scripts fail, the lock icon disappears.",
    what: "Every HTTP asset URL embedded in your HTTPS page.",
  },
  {
    title: "Security headers missing",
    pain: "Modern browsers stop XSS, clickjacking, and cookie theft — but only if your site asks them to. Most don't.",
    what: "CSP, X-Frame-Options, HSTS, X-Content-Type-Options, Referrer-Policy, Permissions-Policy.",
  },
  {
    title: "HTTPS / TLS misconfiguration",
    pain: "Wrong cert, expired cert, weak protocol — browsers show a warning page and visitors bounce immediately.",
    what: "Cert chain validity, modern TLS support, mixed-content surface, HSTS preload eligibility.",
  },
  {
    title: "Cookie hardening missing",
    pain: "Session cookies without Secure / HttpOnly / SameSite are a session-takeover vector for any XSS or CSRF that lands.",
    what: "Every Set-Cookie header captured during the scan — flagged for missing protections.",
  },
];

const WORKFLOW_LINKS = [
  { title: "Scan your repository before deploy", body: "Catch hardcoded secrets, SQL injection, unsafe dependencies, and regressions before code ever reaches production in the browser Playground or local CLI.", href: "/playground", cta: "Open free Playground" },
  { title: "WordPress sites & plugin releases", body: "Running WordPress? Use the dedicated WordPress verification hub for live-site health checks, plugin archive validation, and offline agency packs.", href: "/wp", cta: "Explore WordPress gate" },
  { title: "Signed evidence for security reviews", body: "Pair live posture audits with HMAC-SHA256 signed JSON reports filed under OWASP Top 10 2021 and CIS Controls v8, or deploy offline at org scale.", href: "/product/signed-reports", cta: "Inspect signed reports" },
];

const TIERS = [
  {
    name: "Free Preview",
    price: "$0",
    cadence: "no signup",
    includes: [
      "Top 3 highest-signal issues",
      "Health Score (0-100) + letter grade",
      "Plain-English summary",
      "Best for: deciding whether to dig deeper",
    ],
  },
  {
    name: "Full Report",
    price: "$29",
    cadence: "one-shot",
    highlighted: true,
    includes: [
      "Every clustered issue on your site",
      "Per-cluster fix instructions",
      "Browser runtime capture when the browser pass runs — the report tells you if it didn't",
      "Health Score + per-rule deductions",
      "Best for: post-deploy, post-redesign, quarterly audits",
    ],
  },
];
