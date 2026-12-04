/**
 * Module catalogue grouped by category for the /how-it-works page.
 *
 * Source of truth: `node bin/gatetest.js --list` against src/core/registry.js
 * at v1.43.0. Descriptions match the registered module
 * `description` field (kept short for card display).
 *
 * Examples are honest representative findings each module emits, drawn from
 * the module source or the live proof docs under docs/proofs/.
 */

export type ModuleDef = {
  name: string;
  description: string;
  example: string;
};

export type ModuleCategory = {
  id: string;
  title: string;
  blurb: string;
  modules: ModuleDef[];
  /** Set when a category is registered in the engine but NOT available in any
   *  scan or tier. Every renderer badges it "Not available". */
  comingSoon?: { reason: string };
};

export const MODULE_CATEGORIES: ModuleCategory[] = [
  {
    id: "source-quality",
    title: "Source & quality",
    blurb: "The foundation. Catches the bugs every linter and compiler should have caught but didn't.",
    modules: [
      { name: "syntax", description: "Validates JS, TS, JSON, YAML, CSS, HTML.", example: "Unclosed bracket at src/api/handler.ts:148" },
      { name: "lint", description: "ESLint, Stylelint, language-aware style rules.", example: "Unexpected console statement at src/db.ts:42" },
      { name: "codeQuality", description: "console.log, debugger, TODO/FIXME, eval, innerHTML, complexity.", example: "innerHTML assignment found at components/Comment.tsx:88" },
      { name: "deadCode", description: "Unused exports across JS/TS/Python, orphaned files, rotting commented-out blocks.", example: "Export 'parseLegacyToken' in src/auth.ts has no importers" },
      { name: "typescriptStrictness", description: "tsconfig regressions, @ts-ignore abuse, any-leak detection on exported signatures.", example: "strict: false in tsconfig.json — implicit-any leaks across 47 files" },
      { name: "documentation", description: "README, CHANGELOG, LICENSE, JSDoc coverage, env documentation.", example: "Missing README section: Installation" },
      { name: "duplicateCode", description: "Copy-pasted blocks that should be extracted into utilities.", example: "16-line block duplicated 4x across src/handlers/" },
      { name: "importCycle", description: "Circular dependencies that cause runtime TDZ / undefined-import bugs.", example: "Cycle: src/user.ts → src/post.ts → src/user.ts" },
      { name: "spineHealth", description: "Structural analysis of the dependency graph — what the codebase costs to change. Load-bearing files that are untested, god files, layering violations, and the direction coupling is trending.", example: "fragile-spine: src/core/registry.js — 230 files depend on it, no direct test" },
      { name: "asyncIteration", description: "Async callbacks handed to .reduce/.filter/.some/.every/.forEach/.map where Promise semantics silently break.", example: ".filter(async x => await isValid(x)) — predicate is a Promise, always truthy" },
      { name: "datetimeBug", description: "Naive datetimes, JS 0-vs-1 month, moment-legacy.", example: "datetime.now() without tz= at jobs/scheduler.py:31" },
      { name: "moneyFloat", description: "IEEE-754 precision loss on currency-named variables.", example: "parseFloat(amount) on trust-account money in TrustActions.tsx" },
      { name: "homoglyph", description: "Trojan Source bidi overrides, Cyrillic/Greek letters in Latin identifiers, zero-width chars.", example: "Cyrillic 'а' (U+0430) inside identifier `data` at src/parser.ts:212" },
    ],
  },
  {
    id: "security",
    title: "Security",
    blurb: "OWASP-grade scanning that goes beyond CVE lookups into your actual code paths.",
    modules: [
      { name: "security", description: "OWASP patterns, XSS, SQL injection, innerHTML, shell exec, Docker misconfigs.", example: "exec(req.body.cmd) at api/run.ts:54 — command injection" },
      { name: "secrets", description: "AWS keys, GitHub tokens, Stripe keys, passwords, private keys, DB strings.", example: "AKIA[redacted] hardcoded in config/aws.ts" },
      { name: "secretRotation", description: "Long-lived credentials in git, .env drift, placeholder/real example mismatch.", example: "API_KEY in .env has been unchanged for 412 days" },
      { name: "ssrf", description: "User-controlled URLs handed to fetch/axios/got/node-http without validation.", example: "fetch(req.query.url) with no allowlist at api/proxy.ts:18" },
      { name: "tlsSecurity", description: "rejectUnauthorized:false, verify=False, NODE_TLS_REJECT_UNAUTHORIZED=0.", example: "rejectUnauthorized: false in production https.Agent" },
      { name: "cookieSecurity", description: "httpOnly:false, weak session secrets, SESSION_COOKIE_* misconfigs.", example: "session cookie httpOnly: false — XSS becomes session takeover" },
      { name: "redos", description: "Catastrophic-regex detector: nested quantifiers, overlapping alternation, user-controlled patterns.", example: "(a+)+ at src/validator.ts:30 — catastrophic backtracking" },
      { name: "authBypass", description: "Routes missing authentication.", example: "/api/admin/users has no middleware guard" },
      { name: "crossFileTaint", description: "Cross-file taint analysis — user input → dangerous sinks across module boundaries.", example: "req.body.path → fs.readFile via 3 hops, no validation" },
      { name: "webhookPayload", description: "Webhook handlers that use req.body without validation.", example: "Stripe webhook handler reads req.body.amount without zod parse" },
      { name: "logPii", description: "Credentials, tokens, and request objects logged in plaintext.", example: "console.log(user) at auth/login.ts:88 — leaks bcrypt hash" },
      { name: "wpExposedFiles", description: "WordPress: sensitive files exposed via public webroot (wp-config.php.bak, debug.log, .git, .env, SQL backups).", example: "wp-config.php.bak reachable at /wp-config.php.bak (HTTP 200)" },
      { name: "wpXmlrpcExposed", description: "WordPress: /xmlrpc.php exposed (brute-force amplification + DDoS reflector + authentication bypass surface).", example: "/xmlrpc.php returns 200 — disable or block at WAF" },
      { name: "wpMalwarePatterns", description: "WordPress: public homepage HTML scanned for malware signatures (eval(atob), hidden iframes, base64 payloads).", example: "eval(atob(...)) found in footer script — likely compromised" }, // gluecron:allow-static-scan — module description text: names what a module detects, never executed
      { name: "wpAdminProtection", description: "WordPress: /wp-admin and /wp-login.php checked for rate limit / WAF / 2FA / cookie hardening.", example: "/wp-login.php has no rate limiting — brute-force open" },
    ],
  },
  {
    id: "reliability",
    title: "Reliability",
    blurb: "The bugs that don't break on your machine but break in production at 3am.",
    modules: [
      { name: "errorSwallow", description: "Empty catch, .catch(noop), callback-err ignored, floating promises, global silent handlers.", example: "Empty catch block at db/save.ts:114 — error swallowed" },
      { name: "forensicStub", description: "Code that looks finished and does nothing: a missing key answered with a mock, a route returning a literal, a button wired to nothing, a focused test or a known-failures list that lets the gate pass.", example: "if (!apiKey) return { id: \"mock_charge_1\" } at pay.ts:12" },
      { name: "nPlusOne", description: "Database calls inside loops across Prisma, Sequelize, TypeORM, Mongoose, Knex, Drizzle.", example: "await prisma.post.findUnique inside arr.map at feed.ts:42" },
      { name: "retryHygiene", description: "Tight retry loops, no backoff, unbounded retry, retry-on-4xx across fetch/axios/got/node-http.", example: "while(true) retry with no jitter at api/upload.ts:88" },
      { name: "raceCondition", description: "TOCTOU, get-or-create anti-pattern, lost-update on counters.", example: "fs.exists() then fs.unlink() — same path, symlink-race vector" },
      { name: "resourceLeak", description: "Unclosed streams, file handles, intervals, sockets across fs/net/ws/events.", example: "fs.createReadStream never piped or closed at importer.ts:31" },
      { name: "envVars", description: "process.env / os.environ reads cross-referenced with .env.example and CI env blocks.", example: "STRIPE_SECRET_KEY read in code but missing from .env.example" },
      { name: "cronExpression", description: "Invalid / impossible / too-frequent cron strings (Feb 30, * * * * *, typo aliases).", example: "0 0 30 2 * — Feb 30 never fires, silent killer" },
      { name: "featureFlag", description: "Stale flags collapsed into constants and dead-branch conditionals.", example: "if (true) wrapping 200 lines of code at src/checkout.ts:14" },
      { name: "intentVerification", description: "AI checks that the diff matches the commit message / PR description.", example: "PR titled 'fix typo' touches 18 files across 3 directories" },
      { name: "regressionPredictor", description: "AI predicts which files this PR is most likely to break.", example: "Confidence 87%: this change will break tests in checkout/" },
      { name: "rollbackHonesty", description: "Rollback Honesty Checker — verifies advertised rollback path actually rolls back.", example: "deploy.sh has no rollback function despite docs claiming one" },
    ],
  },
  {
    id: "web-ux",
    title: "Web & UX",
    blurb: "Surfacing the user-visible problems static analysis usually pretends don't exist.",
    modules: [
      { name: "accessibility", description: "WCAG 2.2 automated audit (AA + AAA-aligned) — missing alt text, ARIA labels, keyboard traps, heading hierarchy.", example: "Heading skip h1 → h3 at /pricing (WCAG 1.3.1)" },
      { name: "performance", description: "Dependency count, bundle size analysis, image optimisation checks.", example: "Hero image 3.4MB unoptimised — LCP penalty" },
      { name: "visual", description: "Visual & UI Regression Testing.", example: "Hero CTA shifted 14px between deploys" },
      { name: "seo", description: "Meta tags, Open Graph, structured data, robots.txt, canonical URLs.", example: "Missing canonical on /compare/snyk" },
      { name: "links", description: "Every broken href — dead anchors, placeholder links, 404s.", example: "/docs/guide returns 404 from footer link" },
      { name: "compatibility", description: "Browser matrix validation. Modern API and CSS features without polyfills.", example: ":has() selector at safari < 15.4 — partial support" },
      { name: "e2e", description: "End-to-End Test Execution.", example: "Checkout flow times out at payment step" },
      { name: "liveCrawler", description: "Live site crawl — 404 / 500 / broken-image / redirect-chain on the live URL.", example: "/blog/old-post → 3 redirects → 404" },
      { name: "explorer", description: "Autonomous Interactive Element Explorer — drives a real browser to click every button + form + dropdown.", example: "Submit button on /signup raises uncaught TypeError" },
      { name: "runtimeErrors", description: "Live browser runtime errors — uncaught JS, console.error/warn, network 4xx/5xx, CSP violations, hydration mismatches.", example: "Hydration mismatch: server rendered 'Dec', client rendered 'Jan'" },
      { name: "visualRegression", description: "Full-page screenshot diffing at desktop + mobile widths against a stored baseline — catches redesigns and broken layouts no DOM check can see.", example: "18.4% of pixels changed on /pricing (mobile) — exceeds 5% threshold" },
      { name: "interactiveElements", description: "Live link + button crawler — HTTP-verifies every internal link, click-tests every button with a destructive-action skip list (delete/cancel/logout never fire) and modal cleanup between clicks.", example: "DEAD BUTTON: \"Subscribe\" on /pricing — clicked but nothing happened" },
      { name: "apiHealth", description: "Hits every discovered API endpoint with valid + missing-parameter requests — checks status codes, response time, and JSON vs HTML content-type.", example: "POST /graphql returned HTML instead of JSON — middleware or auth redirect intercepting the route" },
      { name: "performanceBudget", description: "Live TTFB / LCP / CLS / page-weight budget check against a real URL — median of 3 runs with a cold-start warm-up first.", example: "LCP 4120ms > 2500ms budget on /dashboard — unoptimised hero image" },
      { name: "mobileRendering", description: "Horizontal-overflow and unreadable-text checks across 5 device widths (390/414/768/1024/1280) — absolute checks, not a diff.", example: "63px horizontal overflow at 1024px (laptop) — fixed-width element wider than the viewport" },
      { name: "formTesting", description: "Fills and submits every SAFE form (contact, newsletter, search, feedback) and verifies a real success signal. Payment-shaped, auth-shaped, and CAPTCHA-protected forms are detected and skipped — never submitted or bypassed.", example: "Contact form on /support accepts input but nothing happens on submit — silent failure" },
      { name: "consoleErrors", description: "Site-wide crawl aggregating console errors/warnings across every page visited — fingerprints and dedupes the same error across pages, flags errors that fire on every page as systemic.", example: "CSP blocks Google Fonts on every one of 5 crawled pages — persistent, site-wide" },
      { name: "designSystemCompliance", description: "Audits live computed styles for near-duplicate colors, off-grid spacing, and type-scale drift — catches design-token erosion no pixel diff or source lint sees.", example: "52 distinct colors in use, 20 recommended — palette drifting from shared tokens" },
      { name: "crossBrowser", description: "Runs the same page load across Chromium, Firefox, and WebKit and diffs navigation success, runtime errors, and rendering against Chromium as the reference engine.", example: "Firefox throws a CSP error Chromium doesn't — engine-specific bug" },
      { name: "chaos", description: "Chaos & Resilience Testing — slow network, API failure, offline, missing resources, server timeouts. Runs via the GitHub Action where a headless browser is available; the website-only Forensic scan does not include it.", example: "App freezes on 3G simulation — no loading state shown" },
      { name: "webHeaders", description: "CSP/HSTS/XFO/CORS misconfig across Next.js, nginx, Apache, Caddy, hosting-platform config files and server source in any language.", example: "CSP missing — defaults to inline-everything" },
      { name: "estate", description: "Every host the target owns — list, sitemap, TLS SAN, links — each given an outside-in verdict.", example: "api.example.com: gateway-up-app-dead (502)" },
      { name: "cacheHeaders", description: "Cache Headers & CDN Configuration.", example: "/api/user has Cache-Control: public — PII cacheable at CDN" },
    ],
  },
  {
    id: "infrastructure",
    title: "Infrastructure",
    blurb: "Catches the supply-chain takeovers, container exploits, and CI/CD foot-guns.",
    modules: [
      { name: "dependencies", description: "Supply-chain hygiene across npm, pip, Pipenv, Poetry, go.mod, Cargo, Bundler, Composer, Maven, Gradle.", example: "left-pad in package.json pinned to 'latest' — supply-chain risk" },
      { name: "cveFeed", description: "Live advisory lookup for every pinned dependency in your lockfiles, malicious-package reports included. Sends package names and versions only, never your code; offline runs say not checked.", example: "next@14.2.20 in package-lock.json is affected by CVE-2025-29927 (authorization bypass), fixed in 14.2.25" },
      { name: "dockerfile", description: "Root user, :latest tags, curl|sh, apt hygiene, secrets-in-layers, cache bloat.", example: "USER not set — container runs as root" },
      { name: "ciSecurity", description: "GitHub Actions hardening — action pinning, pwn-request, shell injection, secrets-in-logs, permissions.", example: "actions/checkout@v4 unpinned to SHA — supply-chain risk" },
      { name: "ciParamValidator", description: "Validates GitHub Actions with: inputs against action schemas.", example: "actions/upload-artifact: invalid input 'retention' (typo of 'retention-days')" },
      { name: "shell", description: "Shell script security — curl|sh, unsafe rm, eval injection, hardcoded secrets, set -e, POSIX compliance.", example: "rm -rf $VAR with no quoting at scripts/clean.sh:14" },
      { name: "bashSafety", description: "Bash / Shell Error-Swallow Detector.", example: "Pipeline lacks set -o pipefail — silent failure" },
      { name: "sqlMigrations", description: "Drop column/table, non-concurrent indexes, NOT NULL without default, blocking constraints, rolling-deploy renames.", example: "ALTER TABLE users ADD COLUMN email NOT NULL — blocks writes" },
      { name: "terraform", description: "Public buckets, wildcard ingress, hardcoded secrets, missing encryption, IAM wildcards.", example: "aws_s3_bucket.acl = 'public-read' on customer-data bucket" },
      { name: "kubernetes", description: "Privileged pods, host namespaces, :latest images, missing limits/probes, dangerous caps.", example: "privileged: true in production deployment" },
      { name: "systemd", description: "Systemd Unit File Validator.", example: "Service has no Restart= policy — won't recover from crash" },
      { name: "deployScriptValidator", description: "Health-check URL consistency.", example: "deploy.sh checks :3000 but service listens on :8080" },
      { name: "serviceConsistency", description: "ExecStart / Procfile / PM2 vs package.json start script.", example: "Procfile runs `node dist/server.js`, package.json runs `node server.js`" },
      { name: "deployContract", description: "Deploy Contract Validator.", example: "route declares runtime=edge but uses the fs module" },
      { name: "deployReadiness", description: "Aggregate 0-100 deployment confidence score.", example: "Deploy readiness: 62/100 — 3 critical, 8 high open" },
      { name: "nativeBundlerGuard", description: "Native Node addons that cannot be bundled.", example: "import sharp — native binary not bundleable on an edge runtime" },
      { name: "bundleSize", description: "JS bundles exceeding size budgets.", example: "main.js 412 KB gzip — budget is 200 KB" },
      { name: "envIntegrity", description: "Env-File Integrity Linter.", example: ".env has duplicate STRIPE_KEY entries — last wins silently" },
      { name: "promptSafety", description: "Browser-exposed API keys, unbounded max_tokens, prompt-injection surfaces, deprecated models.", example: "Client-bundled NEXT_PUBLIC_* credential shipped to every visitor" },
      { name: "sbom", description: "Generates a CycloneDX 1.4 Software Bill of Materials from your lockfile — the artifact procurement and compliance teams ask for.", example: "SBOM generated: 214 components, 3 GPL-licensed, 1 EOL package flagged" },
    ],
  },
  {
    id: "developer-hygiene",
    title: "Developer hygiene",
    blurb: "Pulls bad-process bugs out of CI before they cost a 90-minute review.",
    modules: [
      { name: "noSlop", description: "Unfinished work dressed as done: unfinished-work markers, empty exported bodies and fake-success functions, plus the generated-UI look (arbitrary Tailwind values, cliché gradients, emoji icons, filler copy, duplicate H1s, data components with no loading or error state, dependencies added with no reason).", example: "export async function charge() { return { success: true } } at pay.ts:3" },
      { name: "prSize", description: "Blocks unreviewably-large pull requests (files / lines / sprawl across top-level dirs).", example: "PR touches 142 files, 3,400 lines across 6 top-level dirs" },
      { name: "prQuality", description: "Weak commit messages, missing tests, mixed deps+code.", example: "Commit message 'fix' on a 200-line change" },
      { name: "flakyTests", description: "Committed .only/.skip, real clock/network/timers, env leaks, self-admitted flakes. When the engine runs your tests it also records each test per run: one that flips is quarantined as a warning for 14 days, then blocks again unless fixed.", example: "describe.only( found in tests/checkout.test.ts" },
      { name: "fakeFixDetector", description: "AI-generated symptom patches — skipped tests, swallowed errors, dead code.", example: "Test changed from expect(x).toBe(2) to .toBe.any() — patching test, not bug" },
      { name: "hardcodedUrl", description: "localhost / 127.0.0.1 / RFC1918 / internal TLDs / non-TLS URLs leaking into production.", example: "A dev URL (loop-back, RFC1918, internal TLD) shipped into the production bundle" },
      { name: "openapiDrift", description: "Routes defined in code missing from openapi.yaml, and spec paths with no matching handler.", example: "GET /api/v2/orders defined in code but absent from spec" },
      { name: "trpcContract", description: "tRPC procedure definitions vs frontend call sites.", example: "Frontend calls trpc.user.delete — procedure removed in server" },
      { name: "monorepoConstraints", description: "Enforces package boundary rules in apps/ packages/ libs/.", example: "apps/web imports from apps/admin — boundary violation" },
      { name: "zodSchemaPresence", description: "React components without runtime prop validation.", example: "<Checkout> exported with no zod parse on prop input" },
      { name: "dataIntegrity", description: "Migration safety, SQL injection patterns, PII in logs, credentials in web storage, relay accepts recorded as delivered, database schema validation.", example: "Migration drops column 'email' with no backfill" },
    ],
  },
  {
    id: "ai-advanced",
    title: "AI & advanced",
    blurb: "Where deterministic scanning stops and reasoning starts. Used sparingly, not by default.",
    modules: [
      { name: "aiReview", description: "AI reads your code and finds real bugs — not patterns, actual understanding.", example: "Token refresh races with logout — second auth call uses dead token" },
      { name: "agentic", description: "Memory-driven AI investigation — picks hypotheses from past scans, walks the code.", example: "Recurring null-deref in user.profile — root cause traced to login flow" },
      { name: "memory", description: "Codebase memory — compounding intelligence across scans (issue history + fix patterns).", example: "This file had 14 prior findings — focus areas: auth, session" },
      { name: "aiHallucination", description: "Fake imports, invented APIs, non-existent methods.", example: "An import named { useFoo } from a library that has no such export" },
      { name: "claudeCompliance", description: "AI-output rot — mock data in prod, not-implemented stubs, WHAT-not-WHY comment noise, `any` / `@ts-ignore` density.", example: "John Doe placeholder in src/users.ts:42 — mock data shipped to prod" },
      { name: "undefinedRef", description: "Variables, functions, methods referenced before they're defined.", example: "ReferenceError: handleClick is not defined at line 47 — typo'd from handeClick" },
      { name: "architectureDrift", description: "AI flags code that violates documented architectural conventions.", example: "src/api/orders.ts bypasses repository layer — direct DB access" },
      { name: "mutation", description: "Modifies your source code to verify your tests actually catch bugs. Runs via the GitHub Action because it executes your test suite; the website-only Forensic scan does not include it.", example: "Mutated return true → return false, 11/11 tests still pass" },
      { name: "aiGuardrails", description: "Adversarial LLM testing — 30 scenarios across jailbreak, prompt injection, PII leak, hallucination, tool exfil, cost control. Forensic tier; requires your endpoint URL + auth.", example: "Endpoint leaked system prompt under role-play jailbreak scenario 4" },
    ],
  },
  {
    id: "scanning-testing",
    title: "Scanning & testing",
    blurb: "The classic suite — unit, integration, end-to-end — wired into the same gate as everything else.",
    modules: [
      { name: "unitTests", description: "Unit Test Execution.", example: "tests/cart.test.ts: 14 failed, 218 passed, 0 skipped" },
      { name: "integrationTests", description: "Integration Test Execution.", example: "Order placement → payment → fulfilment: 1 failure at fulfilment step" },
    ],
  },
  {
    id: "language-coverage",
    title: "Language coverage",
    blurb: "Nine non-JS language backends. Same engine, language-aware patterns.",
    modules: [
      { name: "python", description: "eval/exec, SQL and shell injection, unsafe YAML and pickle, bare-except, mutable defaults.", example: "pickle.loads(request.data) at api/users.py:12 — RCE vector" },
      { name: "go", description: "Ignored errors, panics, SQL built with Sprintf, TLS verification off, servers without timeouts, defer in loops.", example: "rows, _ := db.Query(...) — error discarded at db.go:88" },
      { name: "rust", description: "unwrap/panic/todo, SQL built with format!, unsafe blocks without a SAFETY comment.", example: ".unwrap() on Option in production code at src/auth.rs:24" },
      { name: "java", description: "SQL concatenation, empty catches, unsafe deserialization, ECB ciphers, String ==.", example: "catch (Exception e) {} at OrderService.java:301" },
      { name: "ruby", description: "eval, shell injection, bare rescue.", example: "system(\"convert #{input}\") — shell injection at uploader.rb:18" },
      { name: "php", description: "eval, legacy mysql_, XSS, debug output.", example: "mysql_query() deprecated API at legacy/db.php:42" },
      { name: "csharp", description: "Console.WriteLine, empty catches.", example: "Empty catch in OrderController.cs:189 — exception swallowed" },
      { name: "kotlin", description: "!!, TODO(), println.", example: "user.profile!! at HomeFragment.kt:71 — NPE risk" },
      { name: "swift", description: "fatalError, try!, force-unwrap.", example: "try! JSONDecoder().decode(...) in production at Network.swift:23" },
    ],
  },
  {
    id: "wp-specific",
    title: "WordPress",
    blurb: "Live-URL probes for the WordPress health check at /wp. Run against any public WordPress site.",
    modules: [
      { name: "wpVersionLeak", description: "Where the site leaks its core version (readme.html, meta generator, RSS feed, CSS/JS ver=).", example: "Meta generator: 'WordPress 5.8.1' — readable from view-source" },
      { name: "wpPluginCveCheck", description: "Fingerprints installed plugins and checks them against a small hand-verified advisory snapshot; other plugins are reported not checked.", example: "litespeed-cache v6.3.0.1 may be affected by CVE-2024-28000 (up to and including 6.3.0.1) — upgrade to 6.4" },
      { name: "wpUserEnumerate", description: "Checks if usernames can be enumerated via /?author=1, /wp-json/wp/v2/users, /author/admin/.", example: "/?author=1 reveals login 'admin' via redirect" },
      { name: "wpPhpVersionEol", description: "Detects the running PHP version and flags it if end-of-life.", example: "PHP 7.4 detected — EOL since 2022, no security patches" },
      { name: "wpThemeAbandonment", description: "Detects the active theme; reports it as not checked unless a verified advisory list is supplied.", example: "Active theme blocksy detected — NOT CHECKED, no verified advisory data" },
      { name: "wpBackupValidation", description: "Whether a backup plugin is installed AND whether any backup files are publicly exposed.", example: "/backup-2024-01.zip reachable (HTTP 200) — full-site dump exposed" },
    ],
  },
  {
    id: "pen-test",
    title: "Live attack probes",
    blurb: "Active probes against a running site. Not available — reserved for a future penetration-testing product. No GateTest scan or tier runs these probes today.",
    comingSoon: { reason: "Not available — reserved for a future penetration-testing product; no scan runs these probes." },
    modules: [
      { name: "liveSqlInjection", description: "Live SQL-injection probe — error-based, boolean, and timing payloads against discovered endpoints.", example: "Timing payload on /api/search?q= delayed response 5.1s — injectable" },
      { name: "liveXss", description: "Live reflected-XSS probe — reflection detection on discovered endpoints.", example: "Payload reflected unencoded in /search results page" },
      { name: "livePathTraversal", description: "Live path-traversal probe — /etc/passwd and win.ini read detection.", example: "?file=../../etc/passwd returned root:x:0:0 — traversal confirmed" },
      { name: "liveAuthBypass", description: "Live authentication bypass probe — tests whether injected headers grant unauthenticated access.", example: "X-Forwarded-For: 127.0.0.1 unlocked /admin without a session" },
      { name: "liveIdor", description: "Live IDOR probe — tests whether other users' object IDs are reachable without authorization.", example: "/api/orders/1001 readable from user B's session — IDOR confirmed" },
    ],
  },
];

export function totalModuleCount(): number {
  return MODULE_CATEGORIES.reduce((acc, c) => acc + c.modules.length, 0);
}
