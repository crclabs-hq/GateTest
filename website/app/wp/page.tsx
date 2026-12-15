// WordPress side product landing page — lives at /wp until wp.gatetest.io
// subdomain DNS lands (Boss Rule #4 — Craig).
//
// Voice: plain English for non-technical WordPress owners. No "module fired"
// or "AST traversal." Findings read like a friend telling them what's wrong.

import { UrlScanFlow } from "@/app/components/UrlScanFlow";
import FocusScanButton from "@/app/components/FocusScanButton";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { siteUrl } from "@/app/lib/site-url";
import { SalesClosedNote, SalesGate } from "@/app/components/SalesGate";
import siteStats from "../data/site-stats.json";
import { price } from "../lib/product-catalog.ts";
import { WpPresubmitForm } from "./WpPresubmitForm";

// The wp suite size comes from the generated stats, never typed (Sync Rule).
const WP_CHECKS = siteStats.suites.wp;

export const metadata = {
  alternates: { canonical: siteUrl("/wp") },
  title: "GateTest for WordPress — Health Check, Security Audit, Auto-Fix",
  description:
    "Scan your WordPress site in 60 seconds. Find signs of malware in your public page HTML, leaked credentials, security misconfigurations, and slow pages. Plain-language report.",
};

const DONTS = [
  {
    title: "We don't remove malware.",
    body: "We tell you what's exposed, where, and how to fix it. Cleanup is a manual step. If your site is actively compromised, bring in a security specialist for the cleanup.",
  },
  {
    title: "We don't take backups for you.",
    body: "We tell you if you don't have one, and what to look for in a backup plugin.",
  },
  {
    title: "We don't block attackers in real time.",
    body: "That is a firewall's job. We're the audit that tells you whether your firewall is doing its job.",
  },
];

export default function WordPressLanding() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "WordPress" }]}
      hero={{
        badge: "For WordPress sites",
        title: "Find out what's wrong with your WordPress site.",
        lede: `Paste your URL. We run ${WP_CHECKS} checks on the things attackers look for first: leaked database backups, exposed config files, brute-force-friendly login pages, slow pages and accessibility problems.`,
        audience: "WordPress owners and the developers they hand the report to. No account, nothing to install.",
        primaryNode: <FocusScanButton className="btn-cta">Scan my WordPress site</FocusScanButton>,
        secondary: { label: "What we look for", href: "#looks" },
        buy: { tier: "wp_health", label: "Unlock the full report" },
        visual: (
          <div id="scan" className="mk-visual mk-glass" style={{ padding: "clamp(16px, 2vw, 28px)" }}>
            <UrlScanFlow
              suite="wp"
              endpoint="/api/wp/scan"
              streamEndpoint="/api/wp/scan/stream"
              recommendEndpoint="/api/scan/recommend"
              brandLabel="WordPress scan"
            />
          </div>
        ),
      }}
      proof={{
        figures: [
          { value: WP_CHECKS, label: "checks in the WordPress suite" },
          { value: "3", label: "answers on every report: passed, found, not checked" },
          { value: "0", label: "accounts needed for the free scan" },
        ],
        source: <>Counts come from the engine&apos;s suite table, generated into site-stats.json.</>,
      }}
      faq={[
        { q: "Do I need to install anything?", a: "No. This page scans your public URL: no account, nothing to install or download." },
        { q: "Will it remove malware?", a: "No. It tells you what is exposed, where and how to fix it. Cleanup is a manual step." },
        { q: "Is this the same engine developers use?", a: `Yes. The WordPress suite is part of the same ${TOTAL_MODULES}-module engine, run against your public URL.` },
      ]}
      closing={{
        title: "Ready when you are.",
        body: "Paste your URL and read the plain-language report.",
        primaryNode: <FocusScanButton className="btn-cta">Scan my WordPress site</FocusScanButton>,
        secondary: { label: "Scan any website", href: "/web" },
        buy: { tier: "wp_health", label: "Unlock the full report" },
      }}
    >
      <Block id="presubmit" title="WordPress.org plugin pre-submit check" lede="Upload a plugin .zip archive to run the WordPress.org pre-submit validator over your PHP files and readme.txt before submission. Archives are removed right after the check.">
        <div className="mk-glass" style={{ padding: "clamp(16px, 2vw, 28px)" }}>
          <WpPresubmitForm />
        </div>
      </Block>

      <Block id="looks" title="What we look for">
        <div className="mk-grid">
          {PAINKILLERS.map(({ title, pain, what }) => (
            <div key={title} className="mk-glass mk-card">
              <h3>{title}</h3>
              <p><b style={{ color: "var(--ink)" }}>Why it matters: </b>{pain}</p>
              <p style={{ marginTop: 10 }}><b style={{ color: "var(--ink)" }}>What we check: </b>{what}</p>
            </div>
          ))}
        </div>
      </Block>

      {/* Prices are a paid prompt: shown only while sales are open. Paused, the
          free preview stays described and nothing is offered for sale. */}
      <SalesGate
        closed={
          <Block title="What the free scan gives you">
            <p className="mk-prose">The top three most urgent issues and a plain-language summary. No signup.</p>
            <SalesClosedNote />
          </Block>
        }
      >
        <Block title="Honest pricing" lede="Pay per scan, not per month. Most owners run a scan after every plugin update or once a quarter.">
          <div className="mk-grid">
            {TIERS.map((tier) => (
              <div key={tier.name} className="mk-glass mk-card">
                <h3>{tier.name}</h3>
                <p><b style={{ color: "var(--ink)", fontSize: 28 }}>{tier.price}</b> {tier.cadence}</p>
                <ul className="mk-prose" style={{ paddingLeft: "1.1em", marginTop: 14, fontSize: 15.5 }}>
                  {tier.includes.map((line) => <li key={line}>{line}</li>)}
                </ul>
              </div>
            ))}
          </div>
          <p className="mk-src">Per-scan payment via Stripe. One-time payment, no subscription.</p>
        </Block>
      </SalesGate>

      <Block title="What we don't do" lede="Three things we tell you up front, because hidden limits found after you pay kill trust.">
        <div className="mk-glass mk-feat" data-cols="3">
          {DONTS.map((d) => (
            <div key={d.title}>
              <h3>{d.title}</h3>
              <p>{d.body}</p>
            </div>
          ))}
        </div>
      </Block>
    </MarketingPage>
  );
}

const PAINKILLERS = [
  {
    title: "Leaked database credentials",
    pain: "If your `wp-config.php.bak` or `.git` folder is publicly readable, any visitor can read your database password and download your entire site.",
    what: "wp-config.php.bak, wp-config.php.swp, .git/HEAD, .env, debug.log, error_log, SQL backups in /uploads/.",
  },
  {
    title: "WordPress version exposure",
    pain: "Attackers match your WordPress version against known CVEs. An exposed version tells them which ones to try.",
    what: "readme.html, meta generator tag, RSS feed <generator>, license.txt, CSS/JS ver= query strings.",
  },
  {
    title: "XML-RPC weapon turret",
    pain: "If your site doesn't need xmlrpc.php and it is enabled, attackers can use it as a DDoS reflector against other sites, or to try many passwords in a single request.",
    what: "Whether /xmlrpc.php is reachable, whether pingback.ping is enabled (the DDoS hook).",
  },
  {
    title: "Brute-force-friendly admin",
    pain: "If /wp-admin and /wp-login.php have no rate limit, attackers try millions of credentials per day. A weak admin password is now a question of when, not if.",
    what: "Whether the login page is reachable from the open internet, whether there's a WAF in front, whether usernames are enumerable.",
  },
  {
    title: "Security headers missing",
    pain: "Modern browsers protect against XSS and clickjacking — but only if your site asks them to. Most WordPress sites don't.",
    what: "Content-Security-Policy, X-Frame-Options, Strict-Transport-Security, Referrer-Policy, Permissions-Policy.",
  },
  {
    title: "Accessibility / ADA compliance",
    pain: "Accessibility failures can lead to complaints and legal claims against site owners.",
    what: "Missing alt text, contrast ratios, keyboard navigability, heading hierarchy, ARIA landmarks.",
  },
  {
    title: "Performance / page weight",
    pain: "Google ranks slow sites lower. Slow pages frustrate visitors, and page speed is one of the signals search engines use.",
    what: "Render-blocking scripts in <head>, oversized and non-lazy images, legacy image formats, and heavy script/CSS bundles — read from your live HTML.",
  },
  {
    title: "Broken links + dead images",
    pain: "Broken images crater conversion rates. Broken outbound links damage SEO authority.",
    what: "Every link (anchor href) and image source on your homepage and the internal pages linked from it — up to 25 pages, breadth-first.",
  },
];

const TIERS = [
  {
    name: "Free Preview",
    price: "$0",
    cadence: "no signup",
    includes: [
      "Top 3 most urgent issues",
      "Plain-language summary",
      "Best for: deciding whether to dig deeper",
    ],
  },
  {
    name: "Health Check",
    price: price("wp_health"),
    cadence: "one-shot",
    highlighted: true,
    includes: [
      `Full scan — all ${WP_CHECKS} checks`,
      "Plain-language report you can share",
      "Step-by-step fix instructions",
      "Best for: post-plugin-update, quarterly checkups",
    ],
  },
];
