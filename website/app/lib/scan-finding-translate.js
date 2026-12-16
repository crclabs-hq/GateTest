'use strict';
const { namesAnAiVendor, usesRetiredPhrase } = require('./public-copy-filter');
const SLUG_ALIASES = Object.freeze({
  'missing-alt': 'img-alt', 'missing-lang': 'html-lang', 'heading-order': 'heading-hierarchy', 'form-label': 'input-label',
  'missing-form-labels': 'input-label', 'reduced-motion-js': 'reduced-motion-css', 'contrast-live': 'contrast-static', 'color-contrast': 'contrast-static',
});
const SPECIFIC_TITLES = Object.freeze({
  accessibility: { 'img-alt': 'Images missing alt text', 'html-lang': 'Page missing HTML lang attribute', 'heading-hierarchy': 'Skipped heading hierarchy', 'input-label': 'Form inputs missing labels', 'invalid-role': 'Invalid ARIA role attribute', 'landmark-main': 'Page missing main landmark', 'tabindex-positive': 'Positive tabindex disrupts keyboard order', 'focus-outline': 'Focus outline removed on interactive elements', 'reduced-motion-css': 'Animations ignore reduced-motion preference', 'contrast-static': 'Insufficient text colour contrast' },
  seo: { title: 'Page missing title tag', 'title-empty': 'Empty page title tag', 'title-length': 'Page title length out of range', description: 'Page missing meta description', 'description-length': 'Meta description length out of range', canonical: 'Page missing canonical URL', 'og:title': 'Missing Open Graph title tag', 'og:description': 'Missing Open Graph description tag', 'og:image': 'Missing Open Graph image tag', 'og:url': 'Missing Open Graph URL tag', 'twitter:card': 'Missing Twitter Card type tag', 'twitter:title': 'Missing Twitter Card title tag', 'twitter:description': 'Missing Twitter Card description tag', 'structured-data': 'Page missing structured data (JSON-LD)', 'h1-missing': 'Page missing primary H1 heading', 'h1-multiple': 'Multiple H1 headings on page', sitemap: 'No sitemap.xml found', 'robots-txt': 'No robots.txt found' },
  links: { 'live-broken-links': 'Broken links on site', 'dead-links': 'Dead internal or external links', 'javascript-href': 'Links using unsafe javascript: URLs', 'broken-links': 'Broken links on page', 'broken-link': 'Broken link on page', 'broken-images': 'Broken images on page', 'broken-image': 'Broken image on page', 'empty-href': 'Links with empty href attribute', 'insecure-http': 'Insecure HTTP links on page' },
  performance: { 'render-blocking': 'Render-blocking scripts in head', 'large-images': 'Oversized unoptimized images', 'modern-images': 'Images not using modern formats', 'lazy-loading': 'Below-the-fold images missing lazy loading', 'event-cleanup': 'Event listeners missing cleanup', 'interval-cleanup': 'Timers missing clearInterval cleanup', 'bundle-js': 'JavaScript bundle exceeds size budget', 'bundle-css': 'CSS bundle exceeds size budget', 'bundle-size': 'Bundle size exceeds size budget', 'slow-ttfb': 'Slow server response time (TTFB)', 'heavy-document': 'Oversized HTML document', 'no-compression': 'HTML response sent without compression', lighthouse: 'Performance audit score below budget' },
});
const SLUG_ACRONYMS = { html: 'HTML', aria: 'ARIA', h1: 'H1', h2: 'H2', url: 'URL', urls: 'URLs', seo: 'SEO', lcp: 'LCP', cls: 'CLS', inp: 'INP', fid: 'FID', ttfb: 'TTFB', http: 'HTTP', https: 'HTTPS', og: 'Open Graph', alt: 'alt', css: 'CSS', js: 'JS' };
const MAX_TITLE_LEN = 90;
const GENERIC_SLUGS = new Set(['issue', 'error', 'warning', 'check', 'finding', 'summary']);
const SLUG_SEG_RE = /^[a-z][a-z0-9-]*$/i;
const UNSAFE_TITLE_RE = /(?:^|[\s(`'"=:[<])(?:\/[\w.~-]|~\/|[A-Za-z]:[\\/])|(?:^|[^A-Za-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/|[A-Za-z0-9_-]\/[A-Za-z0-9_.-]*\.[a-z]{1,6}(?=$|[^A-Za-z0-9_])|\b(?:ENOENT|ECONNREFUSED|EACCES|ETIMEDOUT|npx|npm\s+install|node_modules)\b|\bat\s+[\w$.]+\s*\(|[╔-╬]/i;
const ENV_ASSIGN_RE = /\b[A-Z][A-Z0-9_]{2,}=/;
const BLOCKED_TITLE_WORDS = ['play' + 'wright', 'puppe' + 'teer', 'chatgpt', 'gemini'];
const hasOwn = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
const slugSeg = (s) => (s && s.length <= MAX_TITLE_LEN && SLUG_SEG_RE.test(s) ? s.toLowerCase() : '');
const isUnsafeTitle = (text) => !text || text.length > MAX_TITLE_LEN || UNSAFE_TITLE_RE.test(text) || ENV_ASSIGN_RE.test(text) || namesAnAiVendor(text) || usesRetiredPhrase(text) || BLOCKED_TITLE_WORDS.some((w) => text.toLowerCase().includes(w));
function extractRuleSlug(name, prefixRe) {
  const m = typeof name === 'string' ? prefixRe.exec(name) : null;
  const rest = m ? name.slice(m[0].length) : '';
  if (!rest || /^https?:\/\//i.test(rest)) return '';
  const c1 = rest.indexOf(':');
  const a = slugSeg(c1 < 0 ? rest : rest.slice(0, c1));
  if (!a || c1 < 0 || (a !== 'og' && a !== 'twitter')) return a;
  const after = rest.slice(c1 + 1);
  if (/^https?:\/\//i.test(after)) return a;
  const c2 = after.indexOf(':');
  const b = slugSeg(c2 < 0 ? after : after.slice(0, c2));
  return b ? `${a}:${b}` : '';
}
function humanizeSlug(slug) {
  if (!slug || slug.length > MAX_TITLE_LEN) return '';
  const phrase = slug.toLowerCase().replace(/:/g, '-').split('-').filter(Boolean).map((w) => (hasOwn(SLUG_ACRONYMS, w) ? SLUG_ACRONYMS[w] : w)).join(' ').replace(/\bjson ld\b/g, 'JSON-LD').replace(/\bopen graph\b/g, 'Open Graph').trim();
  return phrase && phrase.length <= MAX_TITLE_LEN ? phrase[0].toUpperCase() + phrase.slice(1) : '';
}
function extractFirstClause(message) {
  const s = typeof message === 'string' ? message.trimStart() : '';
  if (!s) return '';
  const slice = s.slice(0, MAX_TITLE_LEN + 32);
  let cut = slice.length;
  for (const sep of ['\n', '\r', '. ', '.\t', ' \u2014 ', ' \u2013 ']) { const idx = slice.indexOf(sep); if (idx >= 0 && idx < cut) cut = idx; }
  if (cut === slice.length && s.length > slice.length) return '';
  let end = cut;
  while (end > 0 && '.: \t'.includes(slice[end - 1])) end--;
  return end >= 4 && end <= MAX_TITLE_LEN ? slice.slice(0, end) : '';
}
function specificTitle(name, message, category, prefixRe, fallback) {
  const rawSlug = extractRuleSlug(name, prefixRe);
  const slug = hasOwn(SLUG_ALIASES, rawSlug) ? SLUG_ALIASES[rawSlug] : rawSlug;
  if (slug && !GENERIC_SLUGS.has(slug)) {
    const table = SPECIFIC_TITLES[category];
    if (table && hasOwn(table, slug)) return table[slug];
    const humanized = humanizeSlug(slug);
    if (humanized && !isUnsafeTitle(humanized)) return humanized;
  }
  const first = extractFirstClause(message);
  return first && !isUnsafeTitle(first) ? first[0].toUpperCase() + first.slice(1) : fallback;
}

/**
 * One shared definition (Doctrine #4) of how a raw engine check becomes a
 * customer-facing finding — issue #695, follow-up from #687 (issue #681).
 *
 * Before this file existed, all FOUR hosted scan routes
 * (`/api/web/scan`, `/api/web/scan/stream`, `/api/wp/scan`,
 * `/api/wp/scan/stream`) each carried their OWN copy of `translateFinding()`.
 * #687 added a `cross-browser:` branch to the two web routes (so a
 * cross-browser finding surfaces under module `crossBrowser` with its
 * evidence, instead of falling into the generic `general` bucket and having
 * its message mangled by a naive `.split(":")`) but the two WP routes never
 * got the same branch — a cross-browser finding on a WordPress scan still
 * lost its evidence. Four independent copies is exactly the shape Doctrine
 * #4 forbids: a fix landed in one copy is not automatically present in the
 * other three.
 *
 * This module is the union of all four routes' branches: the generic
 * web-suite branches (shared by all four — `web`/`wp` both run webHeaders,
 * tlsSecurity, cookieSecurity, crossBrowser, runtimeErrors, the crawl:*
 * family, accessibility, seo, links, performance) plus the WordPress-only
 * branches (`wp-exposed-files:`, `wp-version-leak:`, `wp-xmlrpc:`) that only
 * ever fire for a check name the `wp` suite emits — harmless dead branches
 * on a `web` scan, never reached because those check names don't exist
 * there.
 *
 * All four routes now call `translateFinding` from here — one definition,
 * imported — so a fix (or a new branch, like #687's `cross-browser:`) lands
 * for every route at once and cannot silently drift again.
 */

/**
 * @typedef {{
 *   severity: "error" | "warning" | "info",
 *   title: string,
 *   body: string,
 *   module: string,
 *   ruleKey: string,
 *   verdictSource: "deterministic" | "model" | "mixed",
 * }} ScanFinding
 */

/**
 * Translate a raw module-check into a customer-facing finding. Maps check
 * name prefixes to plain-English title + body copy. Falls back to a
 * lightly-cleaned raw message when no mapping exists, so a new module
 * surfaces something rather than silently dropping its findings.
 *
 * @param {{ name: string, severity?: string, message?: string, verdictSource?: string }} check
 * @returns {ScanFinding | null}
 */
function translateFinding(check) {
  const sev = (check.severity || 'info').toLowerCase();
  if (sev !== 'error' && sev !== 'warning' && sev !== 'info') return null;
  if (sev === 'info') return null; // summaries / config notes are not customer-facing
  if (check.message && check.message.startsWith('wp-exposed-files: probed')) {
    // Drop module-summary chatter from the customer report (WP-only check
    // name — never emitted by the `web` suite).
    return null;
  }

  const name = check.name;
  let title = check.message || name;
  let body = check.message || '';
  let mod = 'general';

  if (name.startsWith('wp-exposed-files:found:')) {
    const file = name.replace('wp-exposed-files:found:', '');
    mod = 'wpExposedFiles';
    title = `Sensitive file exposed: ${file}`;
    body =
      `Anyone on the internet can read \`${file}\` by visiting it directly. ` +
      `Most attackers scan for these specific files within minutes of a new domain going live.` +
      `\n\nWhat to do: log in to your hosting control panel (cPanel / Plesk / SSH) and delete the file. ` +
      `If it's needed for development, move it OUTSIDE the public webroot.`;
  } else if (name.startsWith('wp-version-leak:')) {
    mod = 'wpVersionLeak';
    title = 'WordPress version is publicly visible';
    body =
      (check.message || '') +
      `\n\nWhy this matters: when an attacker knows your exact WordPress version, ` +
      `they can match it against the public CVE database and find known exploits in minutes. ` +
      `Hiding the version doesn't fix the underlying CVE, but it does mean you're not the easy target.`;
  } else if (name === 'wp-xmlrpc:pingback-available') {
    mod = 'wpXmlrpcExposed';
    title = 'Your site can be used as a DDoS weapon';
    body =
      (check.message || '') +
      `\n\nThis is the worst-case xmlrpc.php configuration: pingback.ping is enabled, ` +
      `which lets a third party tell your server to make HTTP requests to ANY other site. ` +
      `Attackers chain dozens of WordPress sites with this flaw to overwhelm a single target.`;
  } else if (name === 'wp-xmlrpc:exposed') {
    mod = 'wpXmlrpcExposed';
    title = 'XML-RPC is enabled (legacy login interface)';
    body = check.message || '';
  } else if (name.startsWith('web-headers:')) {
    mod = 'webHeaders';
    title = 'Missing or weak security header';
    body =
      (check.message || '') +
      `\n\nFix: add the header in your reverse proxy (nginx, Caddy, Apache), CDN (Cloudflare, Fastly), or app server (Next.js headers(), Express helmet middleware).`;
  } else if (name.startsWith('tls-')) {
    mod = 'tlsSecurity';
    title = 'HTTPS / TLS issue';
    body = check.message || '';
  } else if (name.startsWith('cookie-')) {
    mod = 'cookieSecurity';
    title = 'Cookie hardening missing';
    body = check.message || '';
  } else if (name.startsWith('cross-browser:')) {
    // Issue #681 item 2 / #687 / #695: crossBrowser (src/modules/cross-browser.js)
    // already follows the #659 rule — evidence (engine version + error
    // text) in the message, or not-checked with a reason — but with no
    // branch here the finding fell into the generic "general" fallback
    // below, which mangles the title via a naive `.split(":")` (the
    // message's own `https://` colon gets treated as a field separator).
    // Never lose the evidence-rich message either route already computed.
    mod = 'crossBrowser';
    title = 'Cross-browser rendering difference';
    body = check.message || '';
  } else if (name.startsWith('runtime-errors:page-error') || name.startsWith('runtime-errors:initial-status')) {
    mod = 'runtimeErrors';
    title = 'JavaScript error on page load';
    body =
      (check.message || '') +
      `\n\nWhy it matters: uncaught JS errors break interactive features (forms, navigation, search). Real visitors see a blank or partially-loaded page.`;
  } else if (name.startsWith('runtime-errors:console-error')) {
    mod = 'runtimeErrors';
    title = 'Console error during load';
    body = check.message || '';
  } else if (name.startsWith('runtime-errors:network')) {
    mod = 'runtimeErrors';
    title = 'Network resource failed to load';
    body =
      (check.message || '') +
      `\n\nFailed assets (scripts, images, fonts) often mean broken features and a degraded experience.`;
  } else if (name.startsWith('runtime-errors:csp-violation')) {
    mod = 'runtimeErrors';
    title = 'Content Security Policy violation';
    body =
      (check.message || '') +
      `\n\nA real browser blocked something the page tried to do. Often this means a third-party script or analytics tag is broken — or your CSP is too strict for your own code.`;
  } else if (name.startsWith('runtime-errors:mixed-content')) {
    mod = 'runtimeErrors';
    title = 'Mixed content blocked';
    body =
      (check.message || '') +
      `\n\nYour HTTPS page tried to load HTTP assets — modern browsers refuse to load them. Convert all asset URLs to https://.`;
  } else if (name.startsWith('runtime-errors:hydration')) {
    mod = 'runtimeErrors';
    title = 'Hydration mismatch (React/Vue/Next.js)';
    body =
      (check.message || '') +
      `\n\nServer-rendered HTML did not match the client React tree on first paint. Users see flicker, blank content, or interactive elements that don't respond until the page re-renders.`;
  } else if (name.startsWith('runtime-errors:navigation')) {
    mod = 'runtimeErrors';
    title = 'Page failed to load in a real browser';
    body =
      (check.message || '') +
      `\n\nA headless Chromium instance could not reach this page. If a scanner can't load it, real visitors will hit the same wall.`;
  } else if (name === 'crawl:broken-links' || name === 'crawl:broken-images') {
    mod = 'liveCrawler';
    title = name === 'crawl:broken-images' ? 'Broken image(s) on your site' : 'Broken link(s) on your site';
    body =
      (check.message || '') +
      `\n\nVisitors clicking these get a 404 — bad for conversion and SEO.`;
  } else if (name === 'crawl:broken-scripts') {
    mod = 'liveCrawler';
    title = 'Broken JavaScript bundle';
    body =
      (check.message || '') +
      `\n\nWhen a JS file 404s, the features depending on it silently break. Users may not even see an error — they just won't be able to use search, forms, or interactive elements.`;
  } else if (name === 'crawl:broken-stylesheets') {
    mod = 'liveCrawler';
    title = 'Broken stylesheet';
    body =
      (check.message || '') +
      `\n\nVisitors see raw HTML with no styling for the few seconds before the page falls back, or permanently if the file never loads.`;
  } else if (name === 'crawl:missing-meta-description') {
    mod = 'liveCrawler';
    title = 'Pages missing meta description';
    body =
      (check.message || '') +
      `\n\nGoogle's snippet text uses your meta description. Without one, Google guesses — usually poorly. Click-through rate suffers.`;
  } else if (name === 'crawl:missing-canonical') {
    mod = 'liveCrawler';
    title = 'Pages missing canonical link';
    body =
      (check.message || '') +
      `\n\nWithout a canonical, multiple URLs (with/without trailing slash, with/without query strings) can be indexed as separate pages — diluting SEO authority.`;
  } else if (name === 'crawl:slow-pages') {
    mod = 'liveCrawler';
    title = 'Slow-loading pages';
    body =
      (check.message || '') +
      `\n\nReal users bounce when TTFB exceeds ~2.5 seconds. Each second past that costs measurable revenue.`;
  } else if (name === 'crawl:anchor-missing-target') {
    mod = 'liveCrawler';
    title = 'Anchor links pointing at non-existent targets';
    body =
      (check.message || '') +
      `\n\nA visitor clicks the link and nothing happens. Either remove the anchor or add the id to the target element.`;
  } else if (name === 'crawl:duplicate-titles') {
    mod = 'liveCrawler';
    title = 'Duplicate page titles';
    body =
      (check.message || '') +
      `\n\nMultiple pages share a <title>. Browser tabs become indistinguishable and Google de-prioritises duplicated content.`;
  } else if (name === 'crawl:sitemap-missing') {
    mod = 'liveCrawler';
    title = 'No sitemap.xml found';
    body = check.message || '';
  } else if (name === 'crawl:robots-missing') {
    mod = 'liveCrawler';
    title = 'No robots.txt found';
    body = check.message || '';
  } else if (name === 'crawl:favicon-missing') {
    mod = 'liveCrawler';
    title = 'No favicon found';
    body = check.message || '';
  } else if (name.startsWith('crawl:error:')) {
    mod = 'liveCrawler';
    const errType = name.replace('crawl:error:', '');
    title = `Site issue detected: ${errType.replace(/-/g, ' ')}`;
    body = check.message || '';
  } else if (name.startsWith('accessibility:') || name.includes('a11y')) {
    mod = 'accessibility';
    title = specificTitle(name, check.message, 'accessibility', /^(?:accessibility|a11y):/i, 'Accessibility issue');
  } else if (name.startsWith('seo:')) {
    mod = 'seo';
    title = specificTitle(name, check.message, 'seo', /^seo:/i, 'SEO issue');
  } else if (name.startsWith('links:') || name.startsWith('broken-link')) {
    mod = 'links';
    title = specificTitle(name, check.message, 'links', /^(?:links|broken-links?):/i, 'Broken link or image');
  } else if (name.startsWith('performance:') || name.startsWith('perf:')) {
    mod = 'performance';
    title = specificTitle(name, check.message, 'performance', /^(?:performance|perf):/i, 'Performance issue');
  } else {
    title = (check.message || name).split(':').slice(0, 2).join(':');
    body = check.message || `Raw finding: ${name}`;
  }

  return {
    severity: sev,
    title,
    body,
    module: mod,
    ruleKey: name,
    // The Fifty, move 14: passed through from the raw engine check, which is
    // the one place (runner.js TestResult.addCheck) that sets it.
    verdictSource: check.verdictSource === 'model' || check.verdictSource === 'mixed'
      ? check.verdictSource
      : 'deterministic',
  };
}

module.exports = { translateFinding };
