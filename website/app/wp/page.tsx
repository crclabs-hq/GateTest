// WordPress side product landing page — lives at /wp until wp.gatetest.io
// subdomain DNS lands (Boss Rule #4 — Craig).
//
// Voice: plain English for non-technical WordPress owners. No "module fired"
// or "AST traversal." Findings read like a friend telling them what's wrong.

import Link from "next/link";
import { UrlScanFlow } from "@/app/components/UrlScanFlow";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { siteUrl } from "@/app/lib/site-url";
import { FocusScanLink } from "@/app/components/FocusScanLink";
import { SalesClosedNote, SalesGate } from "@/app/components/SalesGate";
import siteStats from "../data/site-stats.json";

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
    body: "We tell you what's exposed, where, and how to fix it. Cleanup is a manual step. If your site is actively compromised, we'll point you at Sucuri or Wordfence for the cleanup.",
  },
  {
    title: "We don't take backups for you.",
    body: "We tell you if you don't have one. UpdraftPlus is free and we'll walk you through setup if needed.",
  },
  {
    title: "We don't block attackers in real time.",
    body: "That's a firewall — Wordfence and Cloudflare are good at it. We're the audit that tells you whether your firewall is doing its job.",
  },
];

export default function WordPressLanding() {
  return (
    <main>
      <PageHero
        align="center"
        eyebrow="For WordPress sites"
        title={<>Find out what&apos;s wrong with your WordPress site.<br /><span className="text-accent">In 60 seconds.</span></>}
        lede={<>
          Paste your URL. We&apos;ll run {WP_CHECKS} checks on things attackers look for first —
          leaked database backups, exposed config files, brute-force-friendly
          login pages, slow pages, accessibility complaints waiting to happen.
          Plain-English report you can act on yourself or hand to your developer.
        </>}
        actions={
          <UrlScanFlow
            suite="wp"
            endpoint="/api/wp/scan"
            streamEndpoint="/api/wp/scan/stream"
            recommendEndpoint="/api/scan/recommend"
            brandLabel="WordPress scan"
          />
        }
      />

      <Section title="What we look for">
        <div className="grid sm:grid-cols-2 gap-6">
          {PAINKILLERS.map(({ title, pain, what }) => (
            <div key={title} className="card p-6">
              <h3 className="font-display font-bold text-lg mb-2 text-foreground">{title}</h3>
              <p className="text-sm text-danger mb-3">
                <span className="font-semibold">Why it matters: </span>
                {pain}
              </p>
              <p className="text-sm text-muted">
                <span className="font-semibold text-foreground">What we check: </span>
                {what}
              </p>
            </div>
          ))}
        </div>
      </Section>

      {/* Prices are a paid prompt: shown only while sales are open. Paused, the
          free preview stays described and nothing is offered for sale. */}
      <SalesGate
        closed={
          <Section alt title="What the free scan gives you">
            <p className="text-base text-muted mb-4 max-w-2xl">
              The top three most urgent issues and a plain-language summary. No signup.
            </p>
            <SalesClosedNote />
          </Section>
        }
      >
      <Section
        alt
        title="Honest pricing"
        lede={<>Pay per scan, not per month. Most owners run a scan after every plugin update or once a quarter — that&apos;s how the pricing was designed.</>}
      >
        <div className="grid sm:grid-cols-2 gap-6 max-w-3xl">
          {TIERS.map((tier) => (
            <div key={tier.name} className={`p-6 ${tier.highlighted ? "card-highlight" : "card"}`}>
              <h3 className="font-display font-bold text-lg mb-1 text-foreground">{tier.name}</h3>
              <p className="font-display text-3xl font-bold mb-1 text-foreground">{tier.price}</p>
              <p className="text-xs text-muted mb-4">{tier.cadence}</p>
              <ul className="text-sm space-y-2 mb-6 text-foreground-secondary">
                {tier.includes.map((line) => (
                  <li key={line} className="flex items-start gap-2">
                    <span className="text-accent mt-0.5">✓</span>
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        <p className="text-xs text-muted mt-8">
          Per-scan payment via Stripe. One-time payment, no subscription.
        </p>
      </Section>
      </SalesGate>

      <Section
        narrow
        title={<>What we DON&apos;T do</>}
        lede={<>Three things we tell you up front — because nothing kills trust faster than discovering hidden limitations after you&apos;ve paid.</>}
      >
        <ul className="space-y-4">
          {DONTS.map((d) => (
            <li key={d.title} className="flex items-start gap-3">
              <span className="text-warning text-xl">!</span>
              <div>
                <p className="font-semibold text-foreground">{d.title}</p>
                <p className="text-sm text-muted">{d.body}</p>
              </div>
            </li>
          ))}
        </ul>
      </Section>

      <Section alt narrow>
        <div className="text-center">
          <h2 className="font-display text-3xl font-bold text-foreground mb-6">Ready when you are.</h2>
          <FocusScanLink className="btn-cta inline-block px-8 py-4 text-lg font-semibold rounded-xl">
            Scan my WordPress site
          </FocusScanLink>
          <p className="text-xs text-muted mt-6">
            Built on the <Link href="/" className="text-accent hover:underline">GateTest</Link> engine
            — the same {TOTAL_MODULES}-module QA gate developers use on their codebases.
          </p>
          <p className="text-sm text-muted mt-4">
            Prefer to run it from wp-admin? A free plugin is in the works — it is not downloadable yet.
            Until it ships, this page runs the same scan against your public URL: no account, nothing to install.
          </p>
        </div>
      </Section>
    </main>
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
    pain: "Attackers match your WordPress version against known CVEs. Hiding the version cuts targeted attacks dramatically.",
    what: "readme.html, meta generator tag, RSS feed <generator>, license.txt, CSS/JS ver= query strings.",
  },
  {
    title: "XML-RPC weapon turret",
    pain: "99% of sites don't use xmlrpc.php — but if it's enabled, attackers use it as a DDoS reflector against other sites, or to brute-force your password 1000x faster.",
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
    pain: "WCAG complaints can become $5K-$100K legal exposure. Every month brings new ADA-compliance lawsuits against e-commerce sites.",
    what: "Missing alt text, contrast ratios, keyboard navigability, heading hierarchy, ARIA landmarks.",
  },
  {
    title: "Performance / page weight",
    pain: "Google ranks slow sites lower. A page that loads in 5 seconds instead of 2 measurably loses traffic and ad revenue.",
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
    price: "$19",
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
