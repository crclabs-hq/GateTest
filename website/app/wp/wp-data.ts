import siteStats from "../data/site-stats.json";
import packCatalog from "../data/pack-catalog.json";
import { CLI_QUICK_COMMAND } from "../lib/distribution";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { price } from "../lib/product-catalog";
import type { WpServiceTab } from "./WpServiceShowcase";

export const WP_CHECKS = siteStats.suites.wp;
export const WP_AGENCY = packCatalog.packs.find((p) => p.id === "wordpress-agency");
export const WP_CERT = packCatalog.packs.find((p) => p.id === "wordpress-plugin-cert");
export const AGENCY_RULES = WP_AGENCY?.rules ?? [];
export const CERT_RULES = WP_CERT?.rules ?? [];

export const WP_SERVICES: WpServiceTab[] = [
  {
    id: "live-health",
    label: "Live Site Health",
    badge: `${WP_CHECKS} live checks`,
    title: "Zero-install live WordPress site security & performance audit",
    overview:
      "Paste any public WordPress URL to check for exposed wp-config backups, open XML-RPC, brute-force login exposure, missing security headers, signs of malware in public page HTML, broken assets, accessibility defects, and slow pages.",
    command: "# Runs live in your browser — no plugin, no credentials, no account\nhttps://gatetest.io/wp#scan",
    outputs: "PASSED · BLOCKED · NOT CHECKED",
    target: "Public WordPress & WooCommerce URLs",
    highlights: ["Exposed credentials & backups", "XML-RPC & login hardening", "CSP, HSTS & TLS headers", "Page weight & accessibility"],
    ctaLabel: "Run live URL scan",
    ctaHref: "#scan",
  },
  {
    id: "presubmit",
    label: "Plugin Pre-Submit",
    badge: "WordPress.org ZIP",
    title: "Pre-submit validator for WordPress.org plugin archives",
    overview:
      "Upload your release .zip before submitting to the WordPress.org review queue. Checks PHP files, plugin headers, ABSPATH direct-access guards, and readme.txt compliance — and deletes the uploaded archive immediately after inspection.",
    command: "# Upload up to 10 MiB .zip directly below\nPOST /api/wp/presubmit (ephemeral, removed right after scan)",
    outputs: "Per-file findings & guidelines",
    target: "Plugin release .zip archives",
    highlights: ["PHP AST security screening", "readme.txt & header validation", "ABSPATH direct-access checks", "Immediate archive deletion"],
    ctaLabel: "Validate a plugin ZIP",
    ctaHref: "#presubmit",
  },
  {
    id: "agency-pack",
    label: "Agency Pre-Deploy Pack",
    badge: `${AGENCY_RULES.length} offline rules`,
    title: WP_AGENCY?.name ?? "WordPress Plugin Pre-Deploy Check",
    overview:
      WP_AGENCY?.description ??
      "Deterministic zero-egress WordPress plugin release gate with N-1 vs N supply-chain update diff auditing and offline Composer license SCA across client fleets.",
    command: `${CLI_QUICK_COMMAND} --offline --pack wordpress-agency`,
    outputs: "Markdown · HTML · JSON · SARIF",
    target: "Agencies, retainers & WooCommerce fleets",
    highlights: ["$wpdb SQLi & XSS echo AST", "Unauth AJAX & REST guards", "N-1 vs N update diff audit", "Offline Composer license SCA"],
    ctaLabel: "Inspect Agency Pack",
    ctaHref: "#agency-pack",
  },
  {
    id: "plugin-cert",
    label: "Plugin Certification",
    badge: `${CERT_RULES.length} cert gates`,
    title: WP_CERT?.name ?? "WordPress Plugin Pre-Release Check",
    overview:
      WP_CERT?.description ??
      "Pre-release and reinstatement certification pack combining PHP AST security proving, release hygiene, N-1 diff auditing, GPL license compatibility, and multi-framework control mapping.",
    command: `${CLI_QUICK_COMMAND} --offline --pack wordpress-plugin-cert`,
    outputs: "SARIF · JSON · Signed evidence",
    target: "Commercial & WordPress.org plugin authors",
    highlights: ["PHP AST security proving", "Release hygiene & headers", "GPL license compatibility", "Six-framework control mapping"],
    ctaLabel: "Inspect Certification Pack",
    ctaHref: "#plugin-cert",
  },
];

export const WP_PAINKILLERS = [
  { title: "Leaked database credentials", pain: "Publicly readable wp-config.php.bak, .git, or SQL dumps expose database credentials directly.", what: "wp-config.php.bak, wp-config.php.swp, .git/HEAD, .env, debug.log, error_log, SQL backups in /uploads/." },
  { title: "WordPress version exposure", pain: "Exposed versions let automated scanners match your site against known CVEs immediately.", what: "readme.html, meta generator tag, RSS feed <generator>, license.txt, CSS/JS ver= query strings." },
  { title: "XML-RPC weapon turret", pain: "Enabled xmlrpc.php allows multi-call password guessing and pingback reflection abuse.", what: "Whether /xmlrpc.php is reachable and whether pingback.ping is enabled." },
  { title: "Brute-force-friendly admin", pain: "Unprotected /wp-admin and /wp-login.php endpoints face continuous automated credential stuffing.", what: "Login reachability, WAF presence, and REST/author username enumeration." },
  { title: "Missing security headers", pain: "Browsers only enforce clickjacking and XSS defenses when your site sends strict headers.", what: "Content-Security-Policy, X-Frame-Options, Strict-Transport-Security, Referrer-Policy, Permissions-Policy." },
  { title: "Accessibility compliance", pain: "Keyboard traps, missing alt text, and low contrast block visitors and raise legal exposure.", what: "Missing alt text, contrast ratios, keyboard navigation, heading hierarchy, and ARIA landmarks." },
  { title: "Performance & page weight", pain: "Heavy scripts and unoptimized media hurt Core Web Vitals, search rankings, and conversion.", what: "Render-blocking <head> scripts, oversized non-lazy images, legacy formats, and script/CSS weight." },
  { title: "Broken links & dead images", pain: "Dead assets erode buyer confidence and waste SEO crawl equity across landing pages.", what: "Anchor hrefs and image sources across your homepage and up to 25 linked internal pages." },
];

export const WP_DONTS = [
  { title: "We don't remove malware.", body: "We report signs of compromise in public HTML, where they appear, and how to remediate. Active compromise cleanup is a manual step with a security specialist." },
  { title: "We don't take backups for you.", body: "We flag exposed backup files and missing recovery posture so your team locks backups down safely." },
  { title: "We don't block attackers in real time.", body: "That is a firewall's job. GateTest is the deterministic verification gate that proves your code, plugins, and headers are locked down before deploy." },
];

export const WP_FAQ = [
  { q: "Do I need to install a WordPress plugin to scan my site?", a: "No. The live WordPress health scan inspects your public URL with zero plugins, zero credentials, and no account required." },
  { q: "How does GateTest help WordPress agencies and plugin developers?", a: `Beyond live URL scans, GateTest ships two offline PHP AST packs (${AGENCY_RULES.length}-rule Agency Pre-Deploy and ${CERT_RULES.length}-rule Plugin Pre-Release) plus an instant WordPress.org .zip pre-submit validator.` },
  { q: "Does the plugin .zip validator store our source code?", a: "No. Uploaded .zip archives are checked in an isolated temporary directory and removed immediately after the report returns." },
  { q: "Is this the same engine developers run in CI?", a: `Yes. The WordPress suite and PHP AST packs run on the same ${TOTAL_MODULES}-module deterministic verification engine with PASSED, BLOCKED, and NOT CHECKED reporting.` },
];

export const WP_TIERS = [
  { name: "Free Preview", price: "$0", cadence: "no signup", includes: ["Top 3 most urgent live-site issues", "Plain-language summary", "Instant WordPress.org .zip pre-submit check"] },
  { name: "WordPress Health Check", price: price("wp_health"), cadence: "one-time per scan", includes: [`Full live audit — all ${WP_CHECKS} WordPress checks`, "Shareable plain-language report", "Step-by-step fix instructions for your developer"] },
];
