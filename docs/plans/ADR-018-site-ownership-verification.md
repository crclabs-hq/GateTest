# ADR-018: Site-ownership verification for the live-site scanners

**Status:** PROPOSED (design only; nothing in this PR changes code, copy or pricing). Stage 0 can ship alone once the open decisions in section 7 are answered.
**Owner's directive (Craig, 2026-11-16, verbatim):** "we must be leaders and lead by example when doing the right thing especially with our engineering we cannot let anyone exploit us".
**Related:** ADR-010 (scanner isolation), `src/core/pentest/dns-verify.js` (the existing DNS-TXT proof, built for the pen-test product), CLAUDE.md "Zero-trust security invariants" (SSRF), Terms "Authority" clause.

## 1. Measured facts (worktree at origin/main 240eec04, 2026-11-16; code read only, no site was scanned or probed)

### 1.1 What is exposed

- Four hosted routes accept ANY URL from an anonymous caller: `website/app/api/wp/scan/route.ts`, `website/app/api/wp/scan/stream/route.ts`, `website/app/api/web/scan/route.ts`, `website/app/api/web/scan/stream/route.ts`. Pages: `website/app/wp/page.tsx`, `website/app/web/page.tsx`.
- Each runs the whole suite (`wp`: 31 modules, `web`: 20; `src/core/config.js:419` and `:502`) in-process. **The free preview withholds findings, not probes**: `runSuite("wp")` runs before the paywall split (`wp/scan/route.ts:~160-215`, preview limit 3 at `web/scan/route.ts:540`). A caller who never pays still causes every probe below to be sent to the target.
- No ownership proof, no consent field, no record of who asked for what. The only control is Terms "Authority" (`website/app/legal/terms/terms-content.ts:107`), which binds the requester and does nothing to the target.
- The paid unlock is bound to the URL (`website/app/lib/full-report-auth.ts` passes `url` and a per-route capability into `full-report-auth-core.js`), so a paid session cannot be reused on another site. Payment is evidence of a card, not of control of the site.
- The scans send an identifiable User-Agent (`GateTest/1.0 Web Scanner (gatetest.io)`, `Mozilla/5.0 (compatible; GateTest-WP-Scanner/1.0)`), so a site operator can recognise and block us. There is no published opt-out and no robots.txt handling for the WordPress probes (not checked for the crawler: `live-crawler-indexability.js` loads robots for indexability findings, not as a stop signal).

### 1.2 Module audit (what a normal visit fetches versus what we fetch)

PASSIVE = requests only the pages and assets a browser visit loads. ACTIVE = requests paths, methods or inputs a visitor would not. ACTIVE-HIGH = hunts for secrets, enumerates identities, sends credentials, or submits data. "Reveals" is what the requester can read in the report.

| Module (suite) | Class | What it sends | What the report reveals to the requester | Source |
|---|---|---|---|---|
| wpExposedFiles (wp) | ACTIVE-HIGH | 26 known-bad paths (`wp-config.php.bak`, `.env*`, `.git/HEAD`, `debug.log`, `*.sql`, `*.zip`...), concurrency 6 (max 20), after a soft-404 baseline probe | which secret-bearing files exist, with severity and reason | `wp-exposed-files.js:38-63`, `:128-145` |
| wpBackupValidation (wp) | ACTIVE-HIGH | 13 backup paths (UpdraftPlus, BackWPup, Duplicator, AI1WM dirs; `backup.sql`, `dump.sql`, `site.zip`...) | which backup artefacts are publicly readable | `wp-backup-validation.js:59-78`, `:190-200` |
| wpUserEnumerate (wp) | ACTIVE-HIGH | `/?author=1`, control `/?author=99999991`, `/wp-json/wp/v2/users` | **names the discovered username** ("leaks the admin username ...", `:135`): the requester receives account names of a site they may not own | `wp-user-enumerate.js:116-165` |
| wpAdminProtection (wp) | ACTIVE-HIGH | GET `/wp-login.php`, GET `/wp-admin/`, **POST a deliberately bad credential** (`log=gatetest-probe-not-a-real-user&pwd=...`) | whether a WAF, rate limit or 2FA marker exists. The POST is a failed login on the target's log and can trip lockouts or alerts | `wp-admin-protection.js:135`, `:211`, `:237-244` |
| wpXmlrpcExposed (wp) | ACTIVE | GET and POST `/xmlrpc.php` with `system.listMethods` | whether xmlrpc and pingback are reachable (the DDoS-reflector precondition) | `wp-xmlrpc-exposed.js:85`, `:100-110` |
| wpVersionLeak (wp) | ACTIVE (low) | homepage plus `readme.html`, `wp-includes/css/dist/version.css`, `jquery-migrate.js`, `/feed/` | exact core version | `wp-version-leak.js:8-12`, `:95`, `:128` |
| wpPhpVersionEol (wp) | ACTIVE (low) | homepage plus one request to a random nonexistent `/<probe>.php` to read the PHP error footer | PHP version, EOL status | `wp-php-version-eol.js:150`, `:169` |
| wpPluginCveCheck (wp) | PASSIVE | homepage only; plugin slugs and versions are read from `/wp-content/plugins/<slug>/?ver=` references in that HTML | installed plugins, versions, CVE matches | `wp-plugin-cve-check.js:137`, `:265` |
| wpThemeAbandonment (wp) | PASSIVE | homepage only (theme from `style.css?ver=` reference) | theme, version, abandonment status | `wp-theme-abandonment.js:89` |
| wpMalwarePatterns (wp) | PASSIVE | homepage, first 256 KB read | injected-script patterns | `wp-malware-patterns.js:155`, `:281-284` |
| webHeaders, cookieSecurity, seo, accessibility, performance (wp, web) | PASSIVE | read the one shared homepage fetch (`config.livePage`) and, for accessibility, a browser render | header, cookie, SEO, a11y facts about the public page | `live-scan-config.js:99` |
| tlsSecurity (wp, web) | PASSIVE | one TLS handshake (`probeTls`, guarded lookup) | protocol, certificate validity | `website/app/lib/site-grade-probe.js:66-104` |
| liveCrawler, links (wp, web) | PASSIVE (volume) | breadth-first crawl, `maxPages: 25`, 6 s per request, `checkExternal: false`; `links` reads the crawler's results | broken links, 404/500s, redirect chains | `src/core/config.js:532` |
| runtimeErrors, consoleErrors, performanceBudget (wp, web) | PASSIVE | a headless browser loads public pages (several loads for the budget median) | JS errors, CSP violations, timings | not read in full; browser modules carry `guardBrowser*` markers |
| mobileRendering, crossBrowser, designSystemCompliance, visualRegression (wp, web) | PASSIVE | the same pages rendered at five widths and three engines | layout and style facts | not read in full |
| apiHealth (wp, web) | ACTIVE | requests every endpoint discovered from OpenAPI, the HTML, **plus a curated common-paths guess list**, in valid and missing-parameter variants, with the method discovery found (not only GET) | endpoint status, timing, content type | `api-health.js:7`, `:251-300` |
| interactiveElements, explorer (wp, web) | ACTIVE | a browser **clicks buttons** (destructive-label skip list), up to 15 and 50 pages, 40 elements per page | "button does nothing" findings | `interactive-elements.js:97-98`, `:235`; `explorer.js:79` |
| formTesting (wp, web) | ACTIVE-HIGH | **fills and submits real forms** (contact, newsletter, search, feedback), up to 10 pages by 10 forms; skips payment, password and CAPTCHA forms; e-mail field is `FIXTURE_EMAIL` | whether each form works | `form-testing.js:1-35`, `:72-73` |
| estate (wp) | ACTIVE | discovers sibling hosts from sitemap, robots `Sitemap:`, certificate SANs and page links, restricted to the target's registrable domain (`estate-helpers.js:129-143`); one DNS resolve and one `GET /` per host, up to 50 hosts, 45 s | per-host verdict (dead, dangling CNAME, off-estate redirect) | `estate.js:1-60`, `estate-helpers.js:18` |
| memory (wp, web) | not network | no outbound request found (zero fetch or guard markers) | local engine state | grep only |

Hosted browser coverage: the web route dispatches the runtime pass to a platform worker only when configured (`web-runtime-gate.js`), and the in-process browser modules skip when Chromium is absent. Whether the production box runs Chromium in-process today was **not checked**; the classification above is what the code does when a browser is present.

### 1.3 Rate limiting

- All four routes call `dbLimiter({ namespace, preset: "webScan", failMode: "open" })` (`wp/scan/route.ts:46`, `wp/scan/stream/route.ts:55`, `web/scan/route.ts:105`, `web/scan/stream/route.ts:65`). The premise that these routes have no limit is wrong. `PRESETS.webScan` is **3 requests per 60 s per client** (`lib/rate-limit.js:401`), counted in Postgres (`db-rate-limit.js`, `rate_limit_windows`), keyed by `clientKey()` (`lib/client-ip.js`), which reads the rightmost trusted proxy hop, so a client-typed `X-Forwarded-For` does not move it.
- The four namespaces are separate counters, so one IP gets about 12 scan requests a minute across the routes, and about 17,000 a day.
- Gaps: **no per-target limit** (a botnet or a rotating-IP pool can aim any number of scans at one victim, each fanning out to dozens or hundreds of requests); **no daily or global ceiling**; `failMode: "open"` falls back to a per-instance count when the store errors, which multiplies the limit by the instance count; no per-registrable-domain limit; no authenticated tier distinction (a paid caller and an anonymous one share the bucket).
- The repo preview (`/api/scan/preview`, `/api/playground/*`) uses `freeSuiteGuard`, 1 per 10 s per IP (`free-suite-limit.ts`); it scans a repository snapshot, not a live site, and is out of scope here.

### 1.4 SSRF

Every outbound fetch for a customer URL was traced to the one guard family in `src/core/ssrf-guard.js` (RFC 1918, loopback, link-local and metadata, `100.64.0.0/10`, the internal mesh `10.77.0.0/24` by name at `:48` and denied unconditionally in `makeGuardedLookup`, IPv6 mapped, NAT64, 6to4, Teredo forms; DNS resolved and every address checked; unreadable address fails closed).

| Call site | Guard | Redirects | DNS rebinding |
|---|---|---|---|
| Route entry, all four | `resolveAndValidateUrl` (`wp/scan/route.ts:96`) | n/a | resolved once |
| Homepage fetch `fetchLivePage` | `guardedFetch` (`live-scan-config.js:99`) | re-validated every hop, max 5, credentials dropped cross-origin | fetch() resolves again: window not closed (stated at `guarded-fetch.js:36-40`) |
| wp-* modules, estate text fetch | `guardedFetch` (`wp-*.js` imports; `estate-helpers.js:392`) | every hop | same window |
| apiHealth | `LiveProbeRunner` with `makeGuardedLookup` and a socket-peer pin (`live-probe-runner.js:95`, `:287`, `:310`) | n/a | closed at connect time |
| liveCrawler HTTP engine | `NODE_EGRESS_GUARD` (`live-crawler-http-engine.js:79`) | per hop | closed (node socket lookup) |
| TLS probe | `guardedLookup` (`site-grade-probe.js:96`) | n/a | closed |
| Browser modules | `guardBrowserContext` route handler per request and hop, WebSocket refusal (`ssrf-guard.js:300`) | every request Chromium makes | **not closed** (documented, D-AU) |
| estate per-host probe | `resolveAndValidateUrl` per host (`estate-helpers.js:413`) | not followed | per-host resolve |

No unguarded call site was found. Residual risk: DNS rebinding inside the fetch() window and inside Chromium. That is bounded by the guards, documented in the code, and not a new finding.

### 1.5 Other ways the scanners can be turned against a third party or against us

These are findings, not fixes. They are carried into Stage 0 as separate small PRs.

1. **Body read has no timeout (DoS against us).** `fetchLivePage` clears its abort timer in `finally` (`src/core/live-scan-config.js:106`) and only then runs `await res.text()` (`:109`). A hostile server that answers the headers and then trickles or streams an unbounded body holds the request, and its memory, with no timer. The wp routes call it as `await fetchLivePage(targetUrl)` (`wp/scan/route.ts:174`, `wp/scan/stream/route.ts:173`) with no deadline and no race (the web route races it against `deadline.raceOr`, `web/scan/route.ts:352`, but the read itself still continues). `maxDuration` is not enforced by `next start` (the web route's own comment, `:28`).
2. **Unbounded response size.** `res.text()` reads whole bodies and slices afterwards (`wp-malware-patterns.js:281-284`, `wp-backup-validation.js:277`, `wp-plugin-cve-check.js:270`, `wp-theme-abandonment.js:182`, `wp-admin-protection.js:323`, `wp-xmlrpc-exposed.js:212`, `wp-php-version-eol.js:283`, `wp-user-enumerate.js:244`). Only `wp-version-leak.js:228-235` streams to a cap. A target answering a probe path with a very large body costs memory before the slice.
3. **Amplification against the target.** One anonymous request produces roughly 26 + 13 + 5 + 4 + up to 25 crawled pages + up to 100 forms + estate hosts requests, plus form submissions and clicks, from our address. At 12 requests a minute per IP and no per-target limit, a small pool of IPs gives sustained load on one victim from a reputable address. The scanner is the weapon.
4. **Active probes through a verified or controlled redirect.** Not exploitable today (nothing is verified), but any design that grants probes by host must not let `guardedFetch` follow a redirect to a different host with active paths. See section 2.
5. **Credential relay.** `auth: { headers, cookie }` (`web-scan-auth.js`) lets the caller attach a session to the crawl. It is dropped on cross-origin redirects (`guarded-fetch.js:76`) and never stored. Not an abuse path against third parties; noted because "scan behind a login" is a stronger claim of authority than a bare URL and should require proof (Stage 2).
6. **Cost without payment.** The deterministic engine runs for free on our box (CPU, sockets, the 50 s budget). The AI cost guard (`server-spend-guard.js`) is not on this path (not checked whether any wp or web module calls the paid key). The cost we carry is compute and our address reputation, not API spend.
7. **Reflection through our mailer** is a new risk this ADR would create (verification e-mail). Section 2.3 caps it.

## 2. Target state

Principle: **proof of control is the price of a request that a visitor would not make.** Passive checks stay free and need no proof. Active checks, the full paid report, and anything behind a login require proof the requester controls the site. Nothing reports a pass for a check withheld for lack of proof: it reports **not checked: needs proof of control** (Doctrine 1 and 6), with the reason in plain words.

### 2.1 One classification, one definition (Doctrine 4)

Add a `probeClass` to each module's registry entry in `src/core/registry.js`: `passive`, `active` or `active-high` (table in 1.2 is the initial assignment). Hosted routes read it through one helper (`src/core/probe-policy.js`: `modulesFor({ suite, proof })`); no route keeps its own list. A test fails if a module in the `wp` or `web` suite has no class, and a control pair pins both sides: `wpExposedFiles` is withheld without proof, `wpThemeAbandonment` is not.

### 2.2 The verification record

Table `site_verifications` (created by a numbered migration through the migration runner, never DDL in a request; see `store-to-migration`): `id`, `tenant_id` (the account or organisation that proved control), `host` (lowercased, punycode, no port), `scope` (`origin` or `domain`), `method` (`email`, `site_token`, `dns_txt`, `file`, `plugin`), `challenge_hash` (HMAC of the secret; the secret is never stored), `status` (`pending`, `verified`, `expired`, `revoked`), `verified_at`, `expires_at`, `last_checked_at`, `evidence` (JSON: the role address used, or the URL and status the token was read from; no page body). Unique on (`tenant_id`, `host`). Every read and write is scoped by `tenant_id` (zero-trust invariant): a verification by tenant A never unlocks a scan for tenant B, and two tenants (an agency and its client) may each hold their own record for the same host.

- **Scope rule.** `site_token`, `file` and `email` prove the exact origin (`https://example.com`, with `www` treated as the same site). `dns_txt` at `_gatetest.<domain>` proves the registrable domain and its subdomains, reusing `verifyDomainOwnership` from `src/core/pentest/dns-verify.js` (one definition; its token generator and instructions are reused, not copied).
- **Active probes never leave the verified scope.** For active and active-high modules `guardedFetch` runs with a same-site redirect policy: a redirect to a host outside the verified scope is not followed and is reported as "redirected away; not probed". Otherwise a verified attacker site could 302 our active paths onto someone else's server. Estate probes only hosts inside the verified scope.
- **Status is re-read, not remembered.** For `site_token` and `file`, each active scan re-reads the proof (one passive request) and refuses if it is gone; that detects a sold or transferred site. `email` proofs expire after 30 days, `site_token` and `file` after 90, `dns_txt` after 365 with a re-check at each scan. Expiry is stored as a timestamp and compared at request time; no background process is needed (stateless control plane).

### 2.3 Proof methods, in the order a non-technical WordPress owner meets them

**(a) Six-digit code to a role address at the site's own domain.** We e-mail a code to one of `admin@`, `administrator@`, `webmaster@`, `hostmaster@`, `postmaster@` at the site's registrable domain (the RFC 2142 and certificate-authority list; the requester picks one, we never accept a free-text address). Rules that make it safe:
- **Never on a shared platform.** A public-suffix list plus a shared-hosting list (`*.wordpress.com`, `*.wixsite.com`, `*.myshopify.com` and so on) refuses this method (and every host-level method that the platform owns), because `admin@wordpress.com` does not prove control of one tenant's blog. Those sites use method (b).
- The domain must have a working MX; the code is a 6-digit CSPRNG value, valid 10 minutes, 5 attempts, stored only as an HMAC; one live code per (`tenant_id`, host).
- **We must not become a mail cannon.** Per role address: 3 sends a day; per target domain: 5 a day across all tenants; per IP: 10 a day; per tenant: 20 a day. The message names GateTest and the requesting account and says "ignore if this was not you". Sent through the existing mail transport (no new service).
- Strength: a catch-all or a hijacked mailbox defeats it. That is why it expires in 30 days and cannot be shared with agency delegation (2.4).

**(b) A short token on the site.** The owner pastes `gatetest-verify=<token>` into WordPress Settings, General, Tagline (or an HTML meta tag `<meta name="gatetest-verify" content="<token>">`). The check reads three places: the homepage HTML, the feed `<description>`, and `/wp-json/` `description` (the WordPress root document exposes the tagline), because themes differ in where the tagline appears. The token is `HMAC(server key, tenant_id | host | nonce)` truncated to 12 base32 characters: it is bound to the requesting tenant and host, so copying one from a competitor's page proves nothing, and seeing it on a public page after verification leaks nothing. Instructions say to remove it after verifying; removal does not break an unexpired verification except where 2.2 re-reads it (then the owner is asked to restore it for active scans, a documented cost of that method; the e-mail and DNS methods avoid it).

**(c) The WordPress plugin (later).** One click signs an attestation (site URL, tenant, time) with a per-site key that the plugin generates and registers; the scanner verifies the signature and a callback. This is the best experience for non-technical owners and also gives us a place to put a standing opt-out. It needs a new distribution channel (see section 7).

**For technical owners and non-WordPress sites:** DNS TXT at `_gatetest.<domain>` (reuses the pen-test verifier) and a file at `/.well-known/gatetest-verify.txt` containing the token.

### 2.4 Agencies

An agency verifies each client site once under its own `tenant_id` and may re-scan without repeating the proof until expiry; the record is the agency's, listed in its account with the client name it gave. The site owner can end it at any time by removing the proof (token, file, TXT), which the re-read in 2.2 detects. `email` proofs are not delegable beyond the requesting tenant. The list is bounded per tenant (default 50 live verifications) so verification is not a way to launder an unlimited host list; raising it is a pricing-adjacent decision (section 7). Verification records are copied nowhere: each is read by `tenant_id` only.

### 2.5 Standing protections that do not depend on proof

- **Per-target and global limits:** per normalised host (3 scans an hour), per registrable domain (20 a day) across all requesters, and a daily global ceiling on anonymous scans, all in `rate_limit_windows` (the counter takes a key other than the client address). The target-keyed limits fail **closed** for active probes when the store errors.
- **Bounded reads:** every probe body is read through one `readBounded(response, maxBytes, deadline)` helper that also covers the whole body read (fixes 1.5 items 1 and 2) and the wp routes get the same wall-clock deadline the web route has.
- **A public opt-out:** a `Disallow` for the `GateTest` user-agent in `robots.txt`, or `/.well-known/gatetest-optout`, stops every request from us to that host (passive included) and is honoured before the first request. Our User-Agent already identifies us; the report-abuse contact is `support@` (existing mailbox).
- **Consent recorded with each scan:** the request carries `authorityConfirmed: true`, and the scan row stores the consent (account or hashed client key, host, time, copy version). Never a pass-through default.
- **Reports tell the truth about their limits:** an unverified report lists the withheld checks as not checked, never as clean.

## 3. Staged execution

**Stage 0: immediate mitigation (can ship alone; needs no verification service).**
1. `probeClass` in the registry and `probe-policy.js`; the four routes run **passive modules only** for requests without paid access, and say so per withheld module (not checked: needs proof of control, not available yet). Paid requests keep active modules in this stage only, behind consent and the audit record (open decision 7.1); formTesting and the admin-protection login POST are withheld from everyone at this stage because they change state on a third party's site.
2. Consent checkbox on `/wp` and `/web` and `authorityConfirmed` in the four request bodies; the route refuses without it; the consent record is stored (needs one small migration, a `scan_consents` table or a column on the scan record, written through the migration runner).
3. Per-host and per-registrable-domain limits and a global anonymous daily ceiling; `failMode: "closed"` for active modules.
4. The two bug fixes in 1.5 (`readBounded` plus a deadline on the wp routes) as their own PR, because they are defects independent of policy.
5. User-agent opt-out honoured (robots and well-known file).
Control pair per rule (Doctrine 3): an unpaid request does not send `/wp-config.php.bak`, and a paid one does; a host in the opt-out list receives zero requests, and one outside it receives the passive set.

**Stage 1: the verification service.** Migration for `site_verifications`; start and check endpoints (`/api/site-verify/start`, `/check`) behind the same rate limits and the mail caps in 2.3; methods (a) and (b); verified requests may run active modules (not formTesting yet); UI in the scan flow ("prove it is your site to turn on deeper checks"); scoped redirect policy in `guardedFetch` for active probes; tenant-scoped reads only.

**Stage 2: enforcement for everyone.** Active and active-high modules, the full paid report, the session-auth crawl and formTesting require a valid verification, including for paid sessions (the paid unlock stays bound to the URL; the verification is the second binding). DNS TXT and file methods; expiry and re-read in 2.2; agency list and revocation view. Payment alone no longer unlocks any active check.

**Stage 3: WordPress plugin.** Method (c), a standing opt-out switch, and an abuse-report path. Distribution on the WordPress directory is a new external integration (section 7).

## 4. What each stage retires

- Stage 0 retires: "anyone can make us probe any site's secret paths for free"; the unbounded body reads; the unlimited per-target rate; the claim by omission that the Terms warranty is the only control.
- Stage 1 retires: the absence of any way for an owner to prove control; the reliance on payment as the only gate for active checks.
- Stage 2 retires: paid-attacker probing; unverified login-session crawls; state-changing probes (forms, bad-credential POST) without proof.
- Stage 3 retires: the need for non-technical owners to edit a tagline or a DNS record.

## 5. Public copy allowed at each stage (Sync Rule; nothing is claimed before it ships)

- **Now (before Stage 0):** nothing new. Do not describe the free scan as limited or consent-based.
- **After Stage 0 ships:** "Free scans run read-only checks on your public pages. Deeper checks that look for exposed files and accounts are part of the paid report." Never "we only scan sites you own".
- **After Stage 1 ships:** "Prove you control your site to turn on the deeper checks." Never imply the proof is required for paid reports yet.
- **After Stage 2 ships:** "Deeper checks run only on sites you have proved you control. Proof lasts up to a year and we re-check it." Terms "Authority" is extended in the same PR.
- **After Stage 3 ships:** mention the WordPress plugin by that name only when it is listed.
- Public copy never names a vendor or model. Surfaces that move together with each stage: `website/app/wp/page.tsx`, `website/app/web/page.tsx`, pricing and checkout copy for `wp_health` and `web_scan`, the Terms, the Marketplace listing if it mentions live-site scans (`integrations/marketplace/listing.md`, not checked), and the MCP remote module list (`website/app/lib/mcp-remote-modules.json`), which also exposes these suites (not checked whether it reaches a live URL).

## 6. Alternatives rejected

- **Payment as proof.** An attacker pays $19. It adds traceability and friction, not authority. Kept only as the Stage 0 bridge.
- **Terms warranty alone (today).** Binds the requester, not the target; no technical effect.
- **Block all active checks for everyone permanently.** Removes the product's most valuable findings (exposed backups, open xmlrpc). Proof restores them for owners.
- **DNS TXT only.** Correct and strong, but a non-technical WordPress owner cannot do it; the audience this scanner exists for would fall away.
- **Verify by an HTTP 200 on a file we name** as the only site method. Needs FTP or a hosting file manager; the tagline needs only the WordPress dashboard.
- **Verify by checking the page title.** A third party cannot be stopped from putting a title on their own site, but an attacker cannot put a token bound to their tenant on someone else's: bound tokens, not shared strings.
- **Trust the requester's e-mail domain** (signed in with `@example.com`). Many owners use webmail; shared hosts break it.
- **A third-party verification service.** A new external integration and a data processor (Boss Rule 7); not needed.
- **An in-process verification cache.** Forbidden (stateless control plane); the record is in Postgres.

## 7. Open decisions and steps that need Craig

1. **Paid access in Stage 0 (Boss Rules 3 and 9).** Recommended: paid sessions keep active probes in Stage 0 (consent and audit record), unpaid are passive only. The alternative is passive-only for everyone until Stage 1, which weakens what the $19 and $29 reports deliver for a few days to weeks. Stage 2 changes what those tiers include; he decides whether the price stays.
2. **Consent and report copy** on `/wp`, `/web` and in the reports (Boss Rule 8; the wording is his).
3. **Terms "Authority" extension** (legal; ships with Stage 2) and the privacy-policy line for the consent record (retention period).
4. **The per-tenant verification cap** (default 50) and whether agencies get a higher one (pricing-adjacent).
5. **WordPress plugin distribution** (Stage 3): a wordpress.org account and listing is a new external integration (Boss Rule 7), with its own review.
6. **Role-address list and the shared-platform denylist** are a safety policy he should see once before Stage 1.
7. Nothing here needs a deploy decision beyond the usual merge-contract path; each stage is a normal PR. No new dependency is proposed: DNS, HMAC, and the existing mail transport cover it.

## 8. Not checked while writing this ADR

Whether the production box has Chromium in-process (affects which browser modules run today); whether any wp or web module reaches the paid AI key; the browser modules' internals beyond their guard markers; robots handling for the WordPress probes; whether `scans` already has a column suitable for the Stage 0 consent record; `integrations/marketplace/listing.md` and `mcp-remote-modules.json` coverage of these suites; the mail transport's current per-address caps. No third-party site was scanned or probed.
