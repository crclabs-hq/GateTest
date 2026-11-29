/**
 * Hardcoded-URL / Localhost / Private-IP Leak Module.
 *
 * The developer tests against a local service, commits `localhost:3000`
 * inline, and the string makes it through review, CI, and into prod.
 * In prod the URL dead-ends, the call 500s, and a feature that
 * "worked on my machine" is broken for every user.
 *
 * Variants:
 *   - `http://localhost:3000` / `http://127.0.0.1:8080` / `http://[::1]:3000` (IPv6 loopback, same rule)
 *   - `http://10.x.x.x`, `http://172.16-31.x.x`, `http://192.168.x.x`
 *     (RFC1918) committed to source
 *   - internal staging hostnames (`.internal`, `.local`, `.lan`,
 *     `.staging`, `.dev.mycompany.com`) baked in
 *   - personal IP addresses (the developer's laptop)
 *   - `http://` (non-TLS) in production code — downgrade attacks
 *
 * Legitimate exceptions (must NOT false-positive):
 *   - test / spec / fixture files
 *   - storybook files
 *   - `.env.example`, `.env.local`, docs, README
 *   - dev-only config blocks guarded by `NODE_ENV !== 'production'`
 *   - constants explicitly named `DEV_URL` / `LOCAL_URL` / `TEST_URL`
 *   - URLs inside block/line comments
 *   - `localhost` inside config schema descriptions / JSDoc
 *   - XML namespace names (`xmlns="http://www.w3.org/2000/svg"`) — a
 *     URI that identifies a vocabulary, never fetched
 *   - RFC 2606 documentation hosts (`example.com`, `*.example`, `*.invalid`)
 *
 * Competitors:
 *   - ESLint doesn't catch it.
 *   - Semgrep has a localhost rule but no RFC1918 / staging coverage.
 *   - SonarQube has one 127.0.0.1 rule, nothing else.
 *   - Nothing unifies localhost + RFC1918 + internal-TLD + non-TLS.
 *
 * Rules:
 *
 *   error:   Hardcoded `http://localhost` / `http://127.0.0.1` /
 *            `http://0.0.0.0` in non-test production source, passed
 *            directly to a network/redirect call or a `location.*`
 *            assignment. Quiet when the SAME host is a data-table value
 *            (an object property or array element in a config/health-
 *            check manifest), a function parameter default, or has an
 *            env/variable-driven port (`` `http://localhost:${port}` ``)
 *            — issue #633: 11/15 sampled findings on a real monorepo were
 *            a per-unit health-check manifest where every entry IS
 *            supposed to be loopback.
 *            (rule: `hardcoded-url:localhost:<rel>:<line>`)
 *
 *   error:   Hardcoded RFC1918 private-range URL
 *            (10/8, 172.16/12, 192.168/16, 169.254/16) in non-test
 *            production source — usually a developer's internal IP.
 *            (rule: `hardcoded-url:private-ip:<rel>:<line>`)
 *
 *   warning: Hardcoded internal-TLD URL (`.internal`, `.local`,
 *            `.lan`, `.corp`, `.intra`) or staging hostname
 *            (`staging.`, `dev.`, `test.`, `qa.`) in production source.
 *            (rule: `hardcoded-url:internal-tld:<rel>:<line>`)
 *
 *   warning: Hardcoded `http://` (non-TLS) external URL in
 *            production source — downgrade vector / mixed content.
 *            (rule: `hardcoded-url:insecure-scheme:<rel>:<line>`)
 *
 * TODO(gluecron): host-neutral — pure source scan.
 */

const fs = require('fs');
const { honoured } = require('../core/inline-markers');
const { hasUseClientDirective } = require('../core/use-client-directive');
const { literalKindAt } = require('../core/source-strip');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { isNonUserFacingPage } = require('../core/scan-scope');
const { isOperatorCliFile } = require('../core/operator-cli');
const BaseModule = require('./base-module');
const { compileRetiredHosts, findRetiredHostHits } = require('../core/retired-hosts');

// Directory excludes beyond what `BaseModule._collectFiles` already skips
// (node_modules, .git, dist, build, coverage, .next, out, …). The old
// private walk (removed under KI #104) also skipped these.
const EXTRA_EXCLUDES = ['.terraform'];

const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);

// Filenames we skip entirely (config examples, docs, local dev infra).
const SKIP_BASENAME_RE = /^(?:\.env(\..*)?|.*\.example|.*\.md|.*\.mdx|README.*|CHANGELOG.*|MIGRATION.*|playwright\.config\..*|vitest\.config\..*|jest\.config\..*|cypress\.config\..*|webpack\.config\..*|vite\.config\..*|rollup\.config\..*)$/i;

// URL-shaped capture. We match `<scheme>://<host>[:port][/path]`. A host
// label begins with a letter or digit: `http://.` at the end of the sentence
// "use https:// instead of http://." is prose, not a host
// (website/app/lib/website-scanner.ts:321, our own scanner, 2026-09-13).
// An IPv6 literal host is bracketed (RFC 3986): `http://[::1]:3000`.
const URL_RE = /\b(https?):\/\/((?:\[[0-9A-Fa-f:.]{1,45}\]|[A-Za-z0-9][A-Za-z0-9_.-]*)(?::\d+)?)(\/[^\s'"`)]*)?/g;

// RFC1918 + link-local + loopback host shapes.
// 10.x, 172.16-31.x, 192.168.x, 169.254.x, 127.x, 0.0.0.0
const PRIVATE_IP_RE = /^(?:10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+)(?::\d+)?$/;
// IPv6 loopback, bracketed as URLs spell it: `[::1]`, the fully written
// `[0:0:0:0:0:0:0:1]` and the IPv4-mapped `[::ffff:127.x.y.z]`. A bare `::1`
// outside brackets is never a URL host (URL_RE cannot capture one).
const LOCALHOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[(?:::1?|(?:0{1,4}:){7}0{0,3}1|(?:0{1,4}:){5}ffff:127\.\d+\.\d+\.\d+|::ffff:127\.\d+\.\d+\.\d+)\]|::1)(?::\d+)?$/i;

// Internal TLDs + common staging subdomain prefixes. `.test` stays here: RFC
// 2606 reserves it, but Valet-style local development uses it for real
// hosts that will not resolve in production. `.example` and `.invalid` are
// the other two RFC 2606 names and they exist to be written down —
// `https://your-site.example` in a CLI usage string is `example.com` with a
// different spelling, so they join DOC_TLD_RE below instead.
const INTERNAL_TLD_RE = /\.(?:internal|local|lan|corp|intra|localhost|test)(?::\d+)?$/i;
const STAGING_HOST_RE = /^(?:staging|stage|dev|test|qa|uat|preprod|pre-prod)\.[A-Za-z0-9_.-]+$/i;

// Variable-name hints that say "this is deliberately dev-only".
const DEV_CONTEXT_LINE_RE = /\b(?:DEV|LOCAL|DEVELOPMENT|TEST|DEBUG|E2E_BASE_URL|MOCK|STUB|FIXTURE|STORYBOOK)[A-Z_]*(?:_URL|_HOST|_ENDPOINT|_BASE|_API)?\b/;

// Dev-guard: `if (process.env.NODE_ENV !== 'production')` / `!== "prod"`
// on the current or a recent line.
// `case 'development':` in a `switch (VERCEL_ENV / NODE_ENV)` is the same
// guard written as a switch (trpc www/src/utils/env.js:41-42).
const DEV_GUARD_RE = /\bprocess\.env\.NODE_ENV\s*(?:===|!==|==|!=)\s*['"`](?:development|dev|test|local|staging)['"`]|NODE_ENV\s*(?:===|!==|==|!=)\s*['"`]production['"`]|__DEV__\b|isDev(?:elopment)?\b|isLocal\b|isTest\b|\bcase\s+['"`](?:development|dev|local|test)['"`]\s*:/;

// The "use env in prod, localhost in dev" pattern in its OTHER spellings —
// each one measured on a real repo and reported as a leak:
//   ternary across lines — `process.env.VERCEL_URL ? 'https://' + … : 'http://localhost:3000'`
//     (trpc www/og-image/pages/api/_ref/vercel.tsx:36-38, utils/fetchFont.ts:3-5)
//   schema default        — zod/joi/yup `.default('http://localhost:3000')`, envalid `devDefault:`
//     (trpc www/src/utils/env.js:16) — a documented dev default IS the fix this rule suggests
//   the bound address     — `server.listen(PORT, () => log(`http://localhost:${PORT}`))`
//     (prisma apps/lsp-playground/src/cli.ts:256-257) — a server announcing where it is listening
//   WHATWG parse base     — `new URL(req.url, 'http://localhost')`, `location.href || 'http://localhost'`: the host is discarded
//     (prisma apps/lsp-playground/src/cli.ts:15 → :30)
const ENV_TERNARY_RE = /\bprocess\.env\.[A-Z_][A-Z0-9_]*\s*\?[^;]*?:\s*['"`]$/;
// A ternary on an env COMPARISON whose loopback arm is the non-production one:
//   `env.VERCEL_ENV === "production" ? "https://…" : "http://localhost:3000"`.
// Read on the RAW text (the compared value is string content). The loopback is quiet only when
// the compare says which arm runs outside production; any other compare or a bare env flag fires.
const PROD_VALUES = new Set(['production', 'prod']);
const DEV_VALUES = new Set(['development', 'dev', 'local', 'test']);
const CMP_ELSE_RE = /\b(?:process\.)?env\.[A-Z_][A-Z0-9_]*\s*(===|==|!==|!=)\s*['"`]([A-Za-z]+)['"`]\s*\?[^;?]*?:\s*['"`]$/;
const CMP_THEN_RE = /\b(?:process\.)?env\.[A-Z_][A-Z0-9_]*\s*(===|==|!==|!=)\s*['"`]([A-Za-z]+)['"`]\s*\?\s*['"`]$/;
function isNonProdTernaryArm(rawWindow) {
  const t = CMP_THEN_RE.exec(rawWindow);
  const e = t ? null : CMP_ELSE_RE.exec(rawWindow);
  const hit = t || e;
  if (!hit) return false;
  const eq = hit[1] === '===' || hit[1] === '==';
  const value = hit[2].toLowerCase();
  const holds = t ? eq : !eq; // is the compare's EQUALITY true on the arm the loopback sits in?
  if (PROD_VALUES.has(value)) return !holds;
  if (DEV_VALUES.has(value)) return holds;
  return false;
}
// A CHAIN of ternaries ending in the loopback: `env.VERCEL_ENV === "production" ? A : env.VERCEL_ENV === "preview" ? B : "http://localhost:3000"`.
// The last arm runs only when EVERY compare failed, so one `=== 'production'` compare in the chain
// makes it the non-production arm (t3-oss/create-t3-turbo apps/nextjs/src/auth/server.ts). The chain must
// be unbroken (`?`/`:` alternating, no `;`); a `!==` compare or any other value does not qualify.
const CHAIN_PROD_COMPARE_RE = /\b(?:process\.)?env\.[A-Z_][A-Z0-9_]*\s*(?:===|==)\s*['"`](?:production|prod)['"`]\s*\?/;
const CHAIN_FIRST_ARM_RE = /^[^;?]*?:\s*/;
const CHAIN_NEXT_ARM_RE = /^[^;?]*?\?[^;?]*?:\s*/;
/** Does `window` end in the loopback arm of a ternary chain that opened on `env.X === 'production' ?` (one compare per arm, no `;`)? */
function isNonProdChainElse(window) {
  const hit = CHAIN_PROD_COMPARE_RE.exec(window);
  if (!hit) return false;
  let rest = window.slice(hit.index + hit[0].length);
  const first = CHAIN_FIRST_ARM_RE.exec(rest);
  if (!first) return false;
  rest = rest.slice(first[0].length);
  for (let m = CHAIN_NEXT_ARM_RE.exec(rest); m; m = CHAIN_NEXT_ARM_RE.exec(rest)) rest = rest.slice(m[0].length);
  return !/[;?]/.test(rest) && /['"`]$/.test(rest);
}
// The comment block directly above the top-level declaration that holds the loopback says it is not for
// runtime ("This configuration is NOT intended for runtime use": a CLI-only schema-generation config).
const NOT_FOR_RUNTIME_RE = /\b(?:not|never)\s+(?:be\s+)?(?:intended\s+)?(?:for|at)\s+(?:runtime|production)\b|\bnot\s+(?:to\s+be\s+)?used\s+(?:at|in)\s+(?:runtime|production)\b/i;
function isInNotForRuntimeDecl(lines, i) {
  let k = i;
  while (k > 0 && (lines[k].trim() === '' || /^[\s)}\]]/.test(lines[k]))) k -= 1; // up to the declaration's first line
  const isComment = (t) => /^\s*(?:\/\/|\/?\*)/.test(t);
  for (let c = k - 1; c >= Math.max(0, k - 12) && isComment(lines[c]); c -= 1) {
    if (NOT_FOR_RUNTIME_RE.test(lines[c])) return true;
  }
  return false;
}
/** `const BASE_URL = 'http://localhost:3000'` whose every other use is a value in the object passed to a function that writes a `.env` file. */
function isDeclaredForEnvWriter(before, source) {
  const d = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*['"`]$/.exec(before);
  if (!d) return false;
  const n = d[1].replace(/\$/g, '\\$');
  const stripped = stripComments(source);
  const use = new RegExp(String.raw`(?<![\w$.])${n}(?![\w$])`, 'g');
  let m;
  let fed = 0;
  while ((m = use.exec(stripped)) !== null) {
    const head = stripped.slice(Math.max(0, m.index - 300), m.index);
    if (/\b(?:const|let|var)\s+$/.test(head)) continue; // the declaration
    const call = /([A-Za-z_$][\w$]*)\s*\(\s*\{[^{}()]*$/.exec(head);
    if (!call || !writesEnvFile(call[1], stripped)) return false;
    fed += 1;
  }
  return fed > 0;
}
// A write call whose arguments name a `.env*` file as a string (`fs.writeFile(path.join(cwd, '.env'), …)`):
// ENV_WRITE_CALL_RE stops at the first `,` or `)`, which a `path.join(…)` first argument contains.
const ENV_WRITE_BODY_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|outputFile|outputFileSync)\s*\([^;]*?['"`][^'"`\n]*\.env[\w.]*['"`]/;
function writesEnvFile(name, source) {
  const n = name.replace(/\$/g, '\\$');
  const decl = new RegExp(String.raw`(?:function\s+${n}\b|(?:const|let|var)\s+${n}\s*=)`).exec(source);
  return !!decl && ENV_WRITE_BODY_RE.test(functionBody(source, decl.index + decl[0].length));
}
// `socketPath ? 'http://localhost' : …` — the host is a dummy base for a Unix-socket request (axios lib/adapters/http.js).
const SOCKET_BASE_RE = /\bsocket(?:Path)?\s*\?\s*['"`]$/;
// Writing the address into a `.env` file: `fs.writeFileSync('.env', `URL=http://localhost:3000`)` is a setup script producing dev config.
const ENV_WRITE_CALL_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|outputFile|outputFileSync)\s*\(\s*[^,)]*\.env\b/;

/** Is line `i` inside the argument list of a call that writes a `.env*` file? (raw lines find the call; masked text counts parens) */
function isInsideEnvFileWrite(lines, masked, i, pos) {
  for (let s = i; s >= Math.max(0, i - 12); s -= 1) {
    const hit = ENV_WRITE_CALL_RE.exec(lines.slice(s, s + 3).join('\n'));
    if (!hit || hit.index >= lines[s].length) continue;
    let depth = 0;
    let closed = false;
    for (let l = s; l <= i && !closed; l += 1) {
      const text = masked[l] || '';
      const from = l === s ? hit.index + hit[0].indexOf('(') : 0;
      const to = l === i ? pos : text.length;
      for (let c = from; c < to && !closed; c += 1) {
        if (text[c] === '(') depth += 1;
        else if (text[c] === ')') { depth -= 1; if (depth === 0) closed = true; }
      }
    }
    if (!closed) return true;
  }
  return false;
}

/** `let URL = "http://localhost:9000"; if (process.env.X) URL = …` — a dev default the code overrides from the environment. */
function isLetOverriddenFromEnv(before, maskedAll) {
  const d = /\b(?:let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?=\s*['"`]$/.exec(before);
  if (!d) return false;
  const n = d[1].replace(/\$/g, '\\$');
  return new RegExp(String.raw`\bif\s*\([^)]*\benv\b[^)]*\)\s*\{?\s*${n}\s*=(?!=)[^;\n]*\benv\b`).test(maskedAll);
}
const SCHEMA_DEFAULT_RE = /\.(?:default|devDefault|catch)\s*\(\s*['"`]$|\bdevDefault\s*:\s*['"`]$/;
const LISTEN_RE = /\.listen\s*\(/;
const BARE_LOCALHOST_RE = /^https?:\/\/localhost\/?['"`]/i;

// `before` and `maskedContent` are the masked text (the parse-base call is
// code); `line` is raw because the `'http://localhost` it looks for is the
// string's own content.
function isUrlParseBase(line, before, maskedContent) {
  if (/\bnew\s+URL\s*\([^,]+,\s*['"`]$/.test(before)) return true;
  // The fallback of a browser location — `window.location.href ||
  // 'http://localhost'`, `document.baseURI ?? 'http://localhost'` — is the
  // origin a relative URL resolves against when there is no window (axios
  // lib/platform/common/utils.js; #418's corpus run, 2026-09-02). A bare
  // host anywhere else — a fetch target, a non-env ternary — still fires:
  // tests/hardcoded-url.test.js holds that control pair.
  if (/\b(?:href|origin|baseURI|location)\)*\s*(?:\|\||\?\?)\s*['"`]$/.test(before)) return true;
  const decl = line.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*['"`]https?:\/\/localhost/);
  return !!decl && new RegExp(`\\bnew\\s+URL\\s*\\([^,]+,\\s*${decl[1]}\\b`).test(maskedContent);
}

// Documentation-URL allowlist — common examples.
const DOC_ALLOWLIST = new Set([
  'example.com',
  'www.example.com',
  'example.org',
  'example.net',
  'your-domain.com',
  'yourdomain.com',
  'mydomain.com',
  'foo.com',
  'bar.com',
]);
// RFC 2606 §2 documentation TLDs (see INTERNAL_TLD_RE for why `.test` is not here).
const DOC_TLD_RE = /\.(?:example|invalid)$/i;

// A URL that IDENTIFIES rather than LOCATES. XML namespace names are URIs by
// spec and W3C's are all `http://` by policy — `xmlns="http://www.w3.org/
// 2000/svg"` is the name of the SVG vocabulary, and no browser, CSP or MITM
// ever fetches it. Six of this repo's own `insecure-scheme` findings were
// that attribute in badge SVGs (website/app/lib/badge-svg.ts:74, 2026-09-13).
// Two tells, either is enough: the W3C host, or the attribute / DOM call
// that takes a namespace name (`xmlns:xlink=`, `createElementNS(`,
// `setAttributeNS(`, `namespaceURI`).
const NAMESPACE_HOSTS = new Set(['www.w3.org']);
const NAMESPACE_CONTEXT_RE = /\bxmlns(?::[\w-]+)?\s*=\s*["'{]*$|\b(?:createElementNS|setAttributeNS|getAttributeNS|hasAttributeNS|removeAttributeNS)\s*\(\s*["']$|\bnamespaceURI\b[^"']*["']$/;

// issue #633 (2026-09-22): Tallrig sampled 15 of 73 `localhost` findings on
// their monorepo. 11/15 were a service-catalog data table — a per-unit
// health-check manifest (`const SERVICES = [{ url: "http://127.0.0.1:8080"
// }]`) where every entry IS supposed to be loopback, not a leaked remote
// target. 2/15 a log banner with a variable port and a function parameter
// default. 2/15 were REAL: a loopback probe missing the env override its
// sibling probes have, at an actual fetch/redirect call site. The
// defendant is the RULE, not the file: a loopback host in a plain
// data-table value, a parameter default, or with a dynamic (env/variable)
// port is configuration, not a hardcoded target — but the SAME host
// passed straight to a network/redirect call keeps firing regardless of
// which file it's in. No per-file allow-list.

// A loopback string sitting right after an object property's `key:` or a
// bare `,`/`[` array-element position — the shape of a data-table entry,
// not a call argument. `before` is the masked line up to (not including)
// the string's own content, so it still ends in the opening quote.
//
// Deliberately NOT a bare `/[:,[]\s*['"\`]$/`: a ternary's `? a : b` uses
// the identical `:` character, and `isStaging ? 'https://…' : 'http://
// localhost:4000'` is a real leak in its false branch, not a data table —
// the FIRST alternative below requires the colon's key to be introduced by
// `{` or `,` (an actual property position), which a ternary's colon never
// is (issue #633, caught by tests/hardcoded-url.test.js's existing
// "non-env ternary" positive control).
const DATA_TABLE_VALUE_RE = /(?:[{,]\s*(?:[A-Za-z_$][\w$]*|['"][^'"]*['"])\s*:\s*['"`]$)|(?:[,[]\s*['"`]$)/;

// The same data-table position, but the string is wrapped in a helper call
// first — `health: http("http://127.0.0.1:3001/api/health")` (issue #657,
// Tallrig's `PINNED_UNITS`: an 18-entry `const X: readonly T[] = [{ …,
// health: http("…") }, …]` table where every entry normalizes its URL
// through a `http()` helper before storing it). DATA_TABLE_VALUE_RE
// requires the string to sit DIRECTLY after `key:`/`,`/`[`; a wrapping
// call defeats it even though the call's result is still just a table
// value, not a fetch target — `isNetworkCallSite` (checked before either
// regex runs) is what still fires when the wrapping call itself IS the
// network call (`url: fetch("http://localhost/x")` keeps blocking).
// For the helper-wrapped form only, `^` is a property position too: in a
// multi-line table the key opens its own line (`    health:
// http("http://127.0.0.1:9120/health"),`, Tallrig's service registry,
// 2026-10-03). A plain multi-line value (`  apiBase: "http://localhost:3000",`
// later passed to fetch) is NOT exempted — tests/confidence-pr85-regression
// pins it as a real leak.
const DATA_TABLE_CALL_ARG_RE = /(?:(?:^|[{,])\s*(?:[A-Za-z_$][\w$]*|['"][^'"]*['"])\s*:\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\(\s*['"`]$)|(?:[,[]\s*[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\(\s*['"`]$)/;

// `probe(url = "http://127.0.0.1:9000/health")` — a configurable default,
// not a hardcoded target. Covers a plain default and a TS-typed one
// (`url: string = "..."`).
const PARAM_DEFAULT_RE = /\(\s*[A-Za-z_$][\w$]*(?:\s*:\s*[^=()]+)?\s*=\s*['"`]$/;

// The port is env/variable-driven — `http://localhost:${port}` — so what
// actually gets dialed is not "localhost" at all once resolved. URL_RE's
// port group only matches literal digits, so a template port leaves `host`
// as the bare loopback name with `:${...}` (or `${...}` with no colon,
// `localhost${suffix}`) immediately following in the RAW line.
// `process.env.X ?? "` / `process.env.X || "` immediately before the literal.
const ENV_NULLISH_DEFAULT_RE = /\bprocess\.env\.[A-Z_][A-Z0-9_]*\s*(?:\|\||\?\?)\s*['"`]$/;
// `(process.env.X as string | undefined) ?? "` -> `process.env.X ?? "`: a TS
// cast / non-null tail on the SAME env read does not change what it is.
const TYPE_TAIL_RE = /(\bprocess\.env\.[A-Z_][A-Z0-9_]*)\s*(?:!|\s+(?:as|satisfies)\s+[^()?|]*(?:\|[^()?|]*)*)?\)?(\s*(?:\|\||\?\?)\s*['"`])$/;
function stripTypeTail(before) {
  const m = TYPE_TAIL_RE.exec(before);
  return m ? `${before.slice(0, m.index)}${m[1]}${m[2]}` : before;
}
const DYNAMIC_PORT_RE = /^:?\$\{/;

// Tallrig PR #9664: an on-box loopback default behind a configurable value is
// not a leak, in the spellings the older rules did not read:
//   `trimmed("X") ?? "…"`, `process.env.X?.trim() || "…"`, `opts.a ?? env(…) ?? "…"`
//   `z.string().catch("…")`, and `const FOO_DEFAULT_URL = "…"`.
// NOT in billing / redirect code: there a localhost fallback is the bug (it
// sends the customer's browser to the wrong host), so evidence of one on the
// line or the few lines above (success_url, cancel_url, returnUrl, redirect,
// checkout) keeps every env/option exemption off. Evidence, never a path.
const BILLING_REDIRECT_RE = /(?:success|cancel|return|redirect)[_-]?(?:url|uri|to)\b|\bredirect|\bcheckout/i;
const MARKER_RE = /\bhardcoded-url-ok\b/;

function isBillingOrRedirect(lines, i) {
  return lines.slice(Math.max(0, i - 4), i + 1).some((l) => BILLING_REDIRECT_RE.test(l));
}

// An env read that keeps its meaning through a method tail:
//   `process.env.X?.trim() || "…"`, `(process.env.X ?? "").trim() || "…"`
const ENV_TAIL_FALLBACK_RE = /\b(?:process|Bun)\.env\.[A-Z_][A-Z0-9_]*(?:\s*\)?(?:\s*\??\.\s*[A-Za-z]+\s*\(\s*\))+|\s*(?:\|\||\?\?)\s*(?:""|'')\s*\)(?:\s*\.\s*[A-Za-z]+\s*\(\s*\))*)\s*(?:\|\||\?\?)\s*['"`]$/;
// An option read at the head of a nullish chain: `opts.apiBaseUrl ?? readEnv(…) ?? "…"`
const OPTION_CHAIN_FALLBACK_RE = /\b(?:config|cfg|conf|configuration|options|opts|settings|params|props|args)\s*\??\.[\w$.?]+\s*(?:\?\?|\|\|)[^;]*(?:\?\?|\|\|)\s*['"`]$/;

/** Loopback literal behind an env read with a method tail, or an option chain: a configurable value's default. */
function isTailOrChainFallback(before) {
  return ENV_TAIL_FALLBACK_RE.test(before) || OPTION_CHAIN_FALLBACK_RE.test(before);
}

/** `hardcoded-url-ok` on this line, the line above, or in the comment block directly above. */
function markerAbove(lines, i) {
  if (MARKER_RE.test(lines[i]) || (i > 0 && MARKER_RE.test(lines[i - 1]))) return true;
  for (let k = i - 1; k >= 0 && /^\s*(?:\/\/|\/?\*)/.test(lines[k]); k -= 1) {
    if (MARKER_RE.test(lines[k])) return true;
  }
  return false;
}

// Call/assignment shapes that actually DIAL or REDIRECT to the URL —
// these keep firing even when the string also happens to sit after a
// colon (`fetch({ url: "http://localhost/x" })` is still a fetch target).
const NETWORK_CALL_NAMES = new Set([
  'fetch', 'axios', 'got', 'ky', 'superagent', 'request', 'redirect',
  'navigate', 'get', 'post', 'put', 'patch', 'delete', 'head', 'push',
  'open', 'send',
]);
const LOCATION_ASSIGN_RE = /\blocation\.(?:href|hash|search)\s*=\s*['"`]$/;

/**
 * The name of the call whose argument list directly encloses the position
 * just before `beforeCode` ends (a string's opening quote) — walking
 * backward and stopping at the first `(` not balanced by a `)` already
 * seen. `fetch("` -> `fetch`; `axios.get("` -> `axios.get`; a nested,
 * already-closed call in between does not confuse it (depth-tracked).
 */
function _enclosingCallee(beforeCode) {
  let depth = 0;
  for (let p = beforeCode.length - 1; p >= 0; p -= 1) {
    const ch = beforeCode[p];
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      if (depth === 0) {
        const head = beforeCode.slice(0, p);
        const m = head.match(/([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*$/);
        return m ? m[1].replace(/\s+/g, '') : null;
      }
      depth -= 1;
    }
  }
  return null;
}

/** Is this loopback string a direct argument to a network/redirect call, or a `location.*` assignment? */
function isNetworkCallSite(before) {
  if (LOCATION_ASSIGN_RE.test(before)) return true;
  const beforeCode = before.replace(/['"`]$/, '');
  const callee = _enclosingCallee(beforeCode);
  if (!callee) return false;
  const segs = callee.split('.');
  return NETWORK_CALL_NAMES.has(segs[segs.length - 1]);
}

// A URL mentioned INSIDE A SENTENCE is documentation, not a target. Gluecron
// (2026-10-03): `"... (e.g. http://localhost:11434)"` in an error message,
// `impact: "Links in emails point at http://localhost:3000 and ..."`, and a
// multi-line prompt template saying `runs at http://localhost:3000 with ...`.
// "Not URL-shaped as a whole" is token-based: the URL is preceded, inside its
// string literal, by a word and whitespace (`point at http://…`, `e.g. http://…`).
// A URL that opens the string or sits straight after punctuation
// (`fetch("https://x.test")` inside a snippet) is still a URL. The one
// carve-out is a shell command line (`curl http://localhost:3000`) — that
// string IS executed.
const SHELL_COMMAND_LITERAL_RE = /^\s*(?:curl|wget|http|https|xh|httpie)\s/i;

/**
 * The raw content of the quoted literal that encloses `idx` on this line, and
 * the URL's offset in it; or null. Delimiters come from the MASKED line
 * (`code`, src/core/source-strip.js via BaseModule._maskedLines — the one
 * definition of where a string begins and ends): contents are blanked there,
 * so the nearest quote character before the URL is its own literal's opener.
 */
function enclosingLiteral(line, code, idx) {
  let open = -1;
  for (let p = Math.min(idx, code.length) - 1; p >= 0 && open === -1; p -= 1) {
    if ('"\'`'.includes(code[p])) open = p;
  }
  if (open === -1) return null;
  const close = code.indexOf(code[open], idx);
  const end = close === -1 ? line.length : close; // unclosed: a template literal that continues
  return { text: line.slice(open + 1, end), at: idx - open - 1 };
}

/** Is the URL at `idx` one word inside a longer, sentence-like string? */
function isProseMention(line, code, idx) {
  const lit = enclosingLiteral(line, code, idx);
  // Outside any literal on this line = the middle of a multi-line template.
  // Such a line is prose only when it carries quote marks of its own that do
  // not enclose the URL (a prompt quoting `"session=…"` or `"design-preview"`
  // around the URL). A bare continuation line — `  preview at http://… for
  // review` — keeps firing: tests/hardcoded-url.test.js pins that one.
  if (lit === null && !/['"`]/.test(line)) return false;
  const text = lit === null ? line : lit.text;
  const before = lit === null ? line.slice(0, idx) : text.slice(0, lit.at);
  if (SHELL_COMMAND_LITERAL_RE.test(text)) return false;
  return /\S\s+$/.test(before);
}

// `X || "http://localhost…"` where X is a config value, not a literal: an
// options property (`opts.baseUrl`, `config.host`), an env read, a settings
// lookup (`getConfiguration("gluecron").get("host")`), or a local bound from
// one of those (`const configured = (opts.configuredBaseUrl || "").trim()`).
// The localhost is the documented dev default of a configurable value
// (Gluecron vscode-extension/src/extension.ts:21, src/lib/google-oauth.ts:215).
const CONFIG_ROOT_RE = /^(?:config|cfg|conf|configuration|options|opts|settings|params|props|args|env|process|import)\b/i;
const CONFIG_MEMBER_RE = /(?:^|[^\w$.])(?:config|cfg|conf|configuration|options|opts|settings|params)\s*(?:\?\.|\.)/i;

function isConfigDerived(before, maskedContent) {
  const head = before.replace(/\s*(?:\|\||\?\?)\s*['"`]$/, '');
  if (/\b(?:getConfiguration|getenv|loadConfig|readConfig)\b/.test(head)) return true;
  const chain = /([A-Za-z_$][\w$]*(?:\s*(?:\?\.|\.)\s*[A-Za-z_$][\w$]*)*)\s*\)*$/.exec(head);
  if (!chain) return false;
  const text = chain[1].replace(/\s+/g, '');
  if (CONFIG_ROOT_RE.test(text) || /\.env\./.test(text)) return true;
  // A bare local: look at the right-hand side of its declaration.
  if (!/^[A-Za-z_$][\w$]*$/.test(text)) return false;
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${text.replace(/\$/g, '\\$')}\\b[^=;\\n]*=([^;]*)`).exec(maskedContent);
  return !!decl && (/\bprocess\.env\b|\bimport\.meta\.env\b|\bgetConfiguration\b/.test(decl[1]) || CONFIG_MEMBER_RE.test(decl[1]));
}

// #17805 (Tallrig): a loopback URL for a sibling service on the same box, with
// an env override, is deliberate and advisory, not a leak:
//   process.env["WORKERS_KV_SERVICE_URL"] ?? "http://127.0.0.1:8096"   (bracket read)
//   trimmed("ORCHESTRATOR_URL") ?? "http://127.0.0.1:9002"             (env helper)
//   const DEFAULT_EMAIL_DOMAIN_URL = "http://127.0.0.1:8788"           (named default,
//     in a file that reads the environment)
// Read on the RAW text before the URL: the masked line blanks the key inside
// the quotes. A bare `fetch("http://localhost:3000")` matches none of these.
// Any environment object, however it is reached: `process.env["X"]`,
// `deps.env["X"]` (an injected env), `env.X`, `ctx.env.X`, `Deno.env.get("X")`
// (Python's `os.environ.get("X", "…")` is not a JS/TS file, so never scanned).
const ENV_BRACKET_FALLBACK_RE = /(?<![\w$])(?:[A-Za-z_$][\w$]*\s*\??\.\s*)*env\s*(?:\?\.)?\s*(?:\[\s*['"`][A-Z][A-Z0-9_]*['"`]\s*\]|\??\.\s*get\s*\(\s*['"`][A-Z][A-Z0-9_]*['"`]\s*\)|\??\.\s*[A-Z][A-Z0-9_]*)\s*(?:\|\||\?\?)\s*['"`]$/;
// An env value that is shipped to browsers, read on the same expression as the
// fallback: its localhost default reaches every visitor, so it is a leak, unless the file is provably server-only.
const PUBLIC_ENV_FALLBACK_RE = /\b(?:NEXT_PUBLIC|NUXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|GATSBY|PUBLIC)_[A-Z0-9_]*['"`]?\s*\]?\s*\)?\s*(?:\|\||\?\?)\s*['"`]$/;
const SERVER_ONLY_DIRS = new Set(['server']);
const SERVER_ONLY_NAME_RE = /^route\.[^/]+$|^next\.config\.[^/]+$|\.server\.[^/]+$/;
const SERVER_ONLY_IMPORT_RE = /^\s*import\s+['"]server-only['"]|require\(\s*['"]server-only['"]\s*\)/m;
/** Provably never bundled for browsers: by path segment/name or an explicit `server-only` import; never by guess. */
function isProvablyServerOnly(rel, content) {
  if (hasUseClientDirective(content)) return false;
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  if (/\.d\.ts$/.test(base)) return false;
  if (SERVER_ONLY_NAME_RE.test(base) || SERVER_ONLY_IMPORT_RE.test(content)) return true;
  const dirs = parts.slice(0, -1);
  // `pages/api/**` only: a bare `api/` directory is as often a client wrapper (`src/api/client.ts`).
  return dirs.some((p, k) => SERVER_ONLY_DIRS.has(p) || (p === 'api' && dirs[k - 1] === 'pages'));
}
// The exemption is for code that is CLEARLY server-side; everything else keeps
// the error (a browser-shipped localhost default reaches every visitor).
// Server-side means: a .ts/.js/.mjs/.cjs file (never .tsx/.jsx), outside the
// UI directories below (by segment, never substring), not `*.client.*`, not an
// App Router page/layout, and without a 'use client' directive.
// Known limit: indirection (`const e = process.env.X; e || "http://localhost"`)
// was never recognised as an env read, here or before this rule; left as it was.
const SERVER_EXT_RE = /\.(?:[cm]?js|ts)$/;
const UI_DIR_SEGMENTS = new Set(['pages', 'components', 'public', 'ui', 'hooks', 'client', 'frontend', 'static']);
const CLIENT_NAME_RE = /\.client\.[^/]+$|^(?:page|layout|template|loading|error|not-found)\.[^/]+$/;

/** Is this file clearly server-side? Segments, never substrings. */
function isServerSideFile(rel, content) {
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  if (!SERVER_EXT_RE.test(base) || /\.d\.ts$/.test(base)) return false;
  if (parts.slice(0, -1).some((p) => UI_DIR_SEGMENTS.has(p))) return false;
  if (CLIENT_NAME_RE.test(base)) return false;
  return !hasUseClientDirective(content);
}
const ENV_HELPER_CALL_RE = /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*\(\s*['"`][A-Z][A-Z0-9_]*['"`]\s*\)\s*(?:\?\?|\|\|)\s*['"`]$/;
const NAMED_DEFAULT_DECL_RE = /\b(?:const|let|var)\s+((?:[A-Z][A-Z0-9_]*_)?DEFAULT[A-Z0-9_]*)\s*(?::\s*string\s*)?=\s*['"`]$/;
// Env helpers by name; any other function counts only if its own body reads
// the environment (`notEnv("ABC") ?? ...` is not an env read).
const KNOWN_ENV_HELPER_RE = /^(?:env|getEnv|getenv|readEnv|requireEnv|optionalEnv|requiredEnv|envOr|envString|envInt|envVar|loadEnv)$/i;
// `env[key]` / `env.X` covers a helper over an injected env object
// (`const trimmed = (key) => env[key]?.trim()`), the shape `readFleetConfig(env)` uses.
const ENV_READ_RE = /\b(?:process|Bun)\.env\b|\bimport\.meta\.env\b|\benv\s*(?:\?\.)?\s*(?:\[|\.[A-Z])/;

/** Source with // and /* *\/ comments blanked (strings respected), so a comment never declares a fallback. */
function stripComments(src) {
  let out = '';
  let q = null;
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const d = src[i + 1];
    if (q) {
      out += c;
      if (c === '\\') { out += d || ''; i += 1; } else if (c === q) q = null;
    } else if (c === '"' || c === "'" || c === '`') { q = c; out += c; }
    else if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i += 1; out += '\n'; }
    else if (c === '/' && d === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') out += '\n'; i += 1; }
      i += 1;
    } else out += c;
  }
  return out;
}

/** The function's OWN body: the brace block after its declaration, or an arrow expression. Never a look-ahead window. */
function functionBody(source, from) {
  const rest = source.slice(from);
  const arrow = /=>\s*/.exec(rest);
  const brace = rest.indexOf('{');
  if (arrow && (brace < 0 || arrow.index < brace) && rest[arrow.index + arrow[0].length] !== '{') {
    const exprStart = arrow.index + arrow[0].length;
    const end = rest.slice(exprStart).search(/;|\n/);
    return rest.slice(exprStart, end < 0 ? undefined : exprStart + end);
  }
  if (brace < 0) return '';
  let depth = 0;
  for (let k = brace; k < rest.length; k += 1) {
    if (rest[k] === '{') depth += 1;
    else if (rest[k] === '}' && (depth -= 1) === 0) return rest.slice(brace, k + 1);
  }
  return rest.slice(brace);
}

function helperReadsEnv(name, source) {
  if (KNOWN_ENV_HELPER_RE.test(name)) return true;
  const n = name.replace(/\$/g, '\\$');
  const decl = new RegExp(String.raw`(?:function\s+${n}\b|(?:const|let|var)\s+${n}\s*=)`).exec(source);
  return !!decl && ENV_READ_RE.test(functionBody(source, decl.index + decl[0].length));
}

/**
 * Judge every USE of the `DEFAULT_*` constant: advisory only when each use
 * (other than its declaration) is an operand of an env read's `??` / `||`.
 * One direct use (`fetch(DEFAULT_API)`) keeps it an error.
 */
function constantIsEnvFallback(name, source) {
  const n = name.replace(/\$/g, '\\$');
  const use = new RegExp(String.raw`\b${n}\b`, 'g');
  const fallbackBefore = [
    /\b(?:process|Bun)\.env\s*(?:\?\.)?\s*\[[^\]]*\]\s*(?:\|\||\?\?)\s*$/,
    /\b(?:process|Bun)\.env\.[A-Z_][A-Z0-9_]*\s*(?:\|\||\?\?)\s*$/,
  ];
  let m;
  let fallbackUses = 0;
  while ((m = use.exec(source)) !== null) {
    const before = source.slice(Math.max(0, m.index - 160), m.index);
    if (new RegExp(String.raw`\b(?:const|let|var)\s+$`).test(before)) continue; // the declaration
    // Any `X ?? NAME` / `X || NAME` / `c ? y : NAME` use is a fallback: the
    // constant is a default, never the dialled address (`fetch(NAME)` is).
    let ok = fallbackBefore.some((re) => re.test(before)) || /(?:\?\?|\|\||[^?:]\s:)\s*$/.test(before);
    const call = /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*\(\s*['"`][A-Z][A-Z0-9_]*['"`]\s*\)\s*(?:\?\?|\|\|)\s*$/.exec(before);
    if (!ok && call && helperReadsEnv(call[1], source)) ok = true;
    if (!ok) return false;
    fallbackUses += 1;
  }
  return fallbackUses > 0;
}

function isLoopbackEnvOverride(rawBefore, rawSource, serverOnly) {
  if (!serverOnly && (PUBLIC_ENV_FALLBACK_RE.test(rawBefore) || PUBLIC_ENV_FALLBACK_RE.test(stripTypeTail(rawBefore)))) return false;
  const source = stripComments(rawSource);
  if (ENV_BRACKET_FALLBACK_RE.test(rawBefore)) return true;
  const h = ENV_HELPER_CALL_RE.exec(rawBefore);
  if (h) return helperReadsEnv(h[1], source);
  const d = NAMED_DEFAULT_DECL_RE.exec(rawBefore);
  return !!d && constantIsEnvFallback(d[1], source);
}

/** The text of the call whose argument list encloses `pos` (masked source, up to 12 lines). */
function enclosingCallText(masked, i, pos) {
  const text = `${masked[i].slice(pos)}\n${masked.slice(i + 1, i + 12).join('\n')}`;
  let depth = 0;
  for (let p = 0; p < text.length; p += 1) {
    if (text[p] === '(') depth += 1;
    else if (text[p] === ')') {
      if (depth === 0) return text.slice(0, p);
      depth -= 1;
    }
  }
  return text;
}

/** `fetch("http://localhost/…", { unix: SOCKET })` — the runtime dials the socket; the URL host is discarded. */
function isUnixSocketCall(before, masked, i, pos) {
  if (!isNetworkCallSite(before)) return false;
  return /(?:^|[{,\s])unix\s*:/.test(enclosingCallText(masked, i, pos));
}

// Nyilo src/lib/engine/sandbox.ts: `http://127.0.0.1:9` handed to a browser as
// its proxy is a deliberate dead end — port 9 is the discard port, so every
// request the sandboxed page makes fails. Nothing is dialled by this code.
// Exempt only when BOTH hold: the port is exactly 9, and the value is used as a
// proxy (`proxy: { server: … }`, `proxyServer:`, `--proxy-server=`), directly or
// through a constant whose every other use is such a proxy slot. A name like
// DEAD_PROXY is never evidence by itself; `fetch("http://127.0.0.1:9/x")` and
// any other port keep firing.
const PROXY_SLOT_RE = /(?:--proxy-server[=\s]|\bproxy(?:Server|Url)?\s*:\s*(?:\{[^{}]*?\bserver\s*:\s*)?)\s*[`'"]?(?:\$\{)?\s*$/i;

/** Port 9 loopback literal that only ever fills a proxy slot. */
function isDeadProxyValue(host, rawBefore, rawSource) {
  if (!/:9$/.test(host)) return false;
  if (PROXY_SLOT_RE.test(rawBefore)) return true;
  const decl = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*['"`]?$/.exec(rawBefore);
  if (!decl) return false;
  const use = new RegExp(String.raw`\b${decl[1].replace(/\$/g, '\\$')}\b`, 'g');
  let m;
  let uses = 0;
  while ((m = use.exec(rawSource)) !== null) {
    const before = rawSource.slice(Math.max(0, m.index - 160), m.index);
    if (/\b(?:const|let|var)\s+$/.test(before)) continue; // the declaration
    if (!PROXY_SLOT_RE.test(before)) return false;
    uses += 1;
  }
  return uses > 0;
}

// The list's own homes name every retired host by definition.
const RETIRED_LIST_HOMES = new Set(['.gatetest.json', 'config/retired-names.json']);
const PROSE_EXT_RE = /\.(?:md|mdx|markdown|rst)$/i;

class HardcodedUrlModule extends BaseModule {
  constructor() {
    super(
      'hardcodedUrl',
      'Hardcoded-URL detector — localhost / 127.0.0.1 / RFC1918 / internal TLDs / non-TLS URLs leaking into production code',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    this._scanRetiredHosts(result, config, projectRoot);
    // Shared walk from BaseModule — honours --diff/--pr scoping (KI #104);
    // the basename skip-list is applied on top of it.
    const files = this._collectFiles(projectRoot, [...SOURCE_EXTS], EXTRA_EXCLUDES)
      .filter((f) => !SKIP_BASENAME_RE.test(path.basename(f)));

    if (files.length === 0) {
      result.addCheck('hardcoded-url:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('hardcoded-url:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s) for hardcoded URLs`,
    });

    let issues = 0;
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('hardcoded-url:summary', true, {
      severity: 'info',
      message: `Hardcoded-URL scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    // Illustration directories join test files here rather than being skipped:
    // a `localhost` URL in `examples/server.js` or `sandbox/client.js` is the
    // demo working as intended, not a production defect. Downgraded to info so
    // it stays visible without failing anyone's build. Measured on axios
    // @81df7a5, where 3 of 5 localhost findings were in exactly those dirs.
    // Benchmark and perf harnesses belong here for the same reason tests and
    // examples do: `http://localhost:3000` in `benchmarks/http-server/` is
    // the harness pointing at the server it is measuring, not a production
    // URL that leaked. Measured on honojs/hono — 12 of its 17 blocking
    // localhost findings were under `benchmarks/`, and 3 more under
    // `runtime-tests/`. Scope, not severity: these stay visible at info.
    const isTestFile = this._isTestPath(rel) || isNonUserFacingPage(rel);
    // A dev-only tool (`frontend/scripts/doctor.mjs`, a shebang file) never
    // ships either — the one definition is src/core/operator-cli.js (#842
    // DR-6). Same rule as tests: scope, not severity — on record at info,
    // never described as "the moment this ships".
    const isDevTool = !isTestFile && isOperatorCliFile(rel, content, projectRoot);
    const offRecord = isTestFile || isDevTool;
    const where = isTestFile
      ? 'in a test file — a fixture, not a leak'
      : 'in a dev-only tool (scripts/, bin/, cli/) — never shipped';
    const clientFile = !isServerSideFile(rel, content);
    const lines = content.split(/\r?\n/);
    const masked = this._maskedLines(content);
    const maskedAll = masked.join('\n');
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];      // raw: the URL text, messages, comment markers
      const code = masked[i] || ''; // masked: every structural match
      // A blank masked line is a comment, or the inside of a template literal
      // spanning lines — the URL check below tells them apart, so no skip here.

      // Suppressor comment on same or previous line — a comment, so raw.
      if (honoured('hardcoded-url-ok', markerAbove(lines, i))) continue;

      // Skip lines whose identifier context says "dev URL". Raw on purpose:
      // measured behaviour also honours a `// DEV only` annotation and a
      // `/MOCK/` path inside the string, and the corpus has not been run on
      // the narrower reading.
      if (DEV_CONTEXT_LINE_RE.test(line)) continue;

      // Skip lines under a dev-guard on the current or last 3 lines. Raw:
      // the guard IS a string comparison (`!== 'production'`).
      const guardWindow = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
      if (DEV_GUARD_RE.test(guardWindow)) continue;

      // Reset regex state.
      URL_RE.lastIndex = 0;
      let m;
      while ((m = URL_RE.exec(line)) !== null) {
        // A URL is by definition string content: it counts only inside a
        // string or template literal — not a comment, not a regex. One
        // definition (src/core/source-strip.js literalKindAt).
        if (literalKindAt(lines, masked, i, m.index) !== 'string') continue;

        const scheme = m[1].toLowerCase();
        const host = m[2];
        const hostNoPort = (host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0]).toLowerCase();
        // 2001:db8::/32 is the IPv6 documentation range (RFC 3849).
        if (/^2001:0*db8:/.test(hostNoPort)) continue;

        // Doc-example URLs are fine.
        if (DOC_ALLOWLIST.has(hostNoPort) || DOC_TLD_RE.test(hostNoPort)) continue;

        // A namespace name is not a network URL. The attribute context is
        // read from the RAW line: inside a template literal the whole
        // `<svg xmlns="…"` is string content and the masked line is blank.
        if (NAMESPACE_HOSTS.has(hostNoPort) || NAMESPACE_CONTEXT_RE.test(line.slice(Math.max(0, m.index - 40), m.index))) continue;

        // URL used inside a string-matching call (`.startsWith(`,
        // `.endsWith(`, `.includes(`, `.indexOf(`, `.match(`, `new RegExp(`,
        // or comparison operators `=== "http..."`) is a filter pattern,
        // not a fetch target.
        const before = code.slice(Math.max(0, m.index - 40), m.index);
        if (/\.(?:startsWith|endsWith|includes|indexOf|lastIndexOf|match|search|test|split|replace|replaceAll)\s*\(\s*['"`]$/.test(before)) continue;
        if (/new\s+RegExp\s*\(\s*['"`]$/.test(before)) continue;
        if (/(?:===|!==|==|!=)\s*['"`]$/.test(before)) continue;

        // Env-fallback: `process.env.X || "http://localhost..."` is
        // explicitly the "use env in prod, localhost in dev" pattern.
        // A public (browser-shipped) env name, or a client-bundle file, keeps it a leak
        // unless the file is provably server-only (route handler, next.config, server/ or api/ dir, 'server-only', *.server.*).
        const nearBefore = line.slice(Math.max(0, m.index - 120), m.index);
        const publicFallback = [nearBefore, stripTypeTail(nearBefore)].some((w) => PUBLIC_ENV_FALLBACK_RE.test(w));
        // Vite / `import.meta.env` reads are bundled for the browser by definition: never server-only by directory.
        const serverOnly = !/\bimport\.meta\.env\b|\bVITE_/.test(nearBefore) && isProvablyServerOnly(rel, content);
        const shipsToBrowser = (clientFile || publicFallback) && !serverOnly;
        // Only a LOOPBACK default is exempt: an RFC1918 / internal-host literal
        // behind `??` still points at somebody's network and keeps firing.
        const loopbackHost = LOCALHOST_RE.test(host);
        const billingFallback = isBillingOrRedirect(lines, i);
        if (loopbackHost && !billingFallback && !shipsToBrowser && ENV_NULLISH_DEFAULT_RE.test(stripTypeTail(code.slice(Math.max(0, m.index - 120), m.index)))) continue;
        const rawWindowBefore = `${lines.slice(Math.max(0, i - 3), i).join('\n')}\n${line.slice(0, m.index)}`;
        const windowBefore = `${masked.slice(Math.max(0, i - 3), i).join('\n')}\n${code.slice(0, m.index)}`;
        if (loopbackHost && !billingFallback && !shipsToBrowser && /(?:\|\||\?\?)\s*['"`]$/.test(windowBefore) && isConfigDerived(windowBefore, maskedAll)) continue;
        if (loopbackHost && !billingFallback && !clientFile && !shipsToBrowser && isTailOrChainFallback(line.slice(Math.max(0, m.index - 160), m.index))) continue;
        // A URL named inside a sentence (error text, prompt template) is prose.
        if (isProseMention(line, code, m.index)) continue;
        // `fetch("http://localhost/…", { unix: SOCKET })` never dials that host.
        if (isUnixSocketCall(before, masked, i, m.index)) continue;
        if (ENV_TERNARY_RE.test(windowBefore)) continue;
        // The ternary condition may sit lines above the arm (`socketPath\n  ? 'http://localhost'`), so the masked window is read too.
        const chainWindow = `${lines.slice(Math.max(0, i - 6), i).join('\n')}\n${line.slice(0, m.index)}`;
        if (loopbackHost && !billingFallback && (isNonProdTernaryArm(rawWindowBefore) || SOCKET_BASE_RE.test(windowBefore) || isNonProdChainElse(chainWindow))) continue;
        if (loopbackHost && !billingFallback && !offRecord && (isInsideEnvFileWrite(lines, masked, i, m.index) || isLetOverriddenFromEnv(before, maskedAll) || isDeclaredForEnvWriter(before, content))) continue;
        if (loopbackHost && !billingFallback && isInNotForRuntimeDecl(lines, i)) continue;
        if (SCHEMA_DEFAULT_RE.test(before)) continue;
        if (LISTEN_RE.test(windowBefore)) continue;
        if (BARE_LOCALHOST_RE.test(line.slice(m.index)) && isUrlParseBase(line, before, masked.join('\n'))) continue;

        if (LOCALHOST_RE.test(host)) {
          // issue #633: a loopback host that is data-table configuration
          // (an object property value, an array element, a parameter
          // default) or whose port is env/variable-driven is not a
          // hardcoded fetch target — UNLESS it's passed straight to a
          // network/redirect call or a `location.*` assignment, which
          // fires regardless of the shape it sits in.
          // A fetch / probe whose PORT is an interpolated variable
          // (`http://127.0.0.1:${port}/health`) dials an on-box service the
          // code just allocated; exempt on the expression's own `${` port,
          // server-side files only (a browser bundle can't reach its box).
          if (!clientFile && DYNAMIC_PORT_RE.test(line.slice(m.index + m[0].length))) continue;
          if (!isNetworkCallSite(before)) {
            const restOfLine = line.slice(m.index + m[0].length);
            if (
              DATA_TABLE_VALUE_RE.test(before)
              || DATA_TABLE_CALL_ARG_RE.test(before)
              || PARAM_DEFAULT_RE.test(before)
              || DYNAMIC_PORT_RE.test(restOfLine)
            ) {
              continue;
            }
          }
          if (!isNetworkCallSite(before) && isDeadProxyValue(host, content.split(/\r?\n/).slice(Math.max(0, i - 2), i).concat(line.slice(0, m.index)).join('\n'), content)) continue;
          const envOverride = !offRecord && !clientFile && !billingFallback && isLoopbackEnvOverride(line.slice(Math.max(0, m.index - 120), m.index), content, serverOnly);          issues += this._flag(result, `hardcoded-url:localhost:${rel}:${i + 1}`, {
            severity: offRecord || envOverride ? 'info' : 'error',
            file: rel,
            line: i + 1,
            host,
            kind: 'localhost',
            message: envOverride
              ? `${rel}:${i + 1} loopback \`${scheme}://${host}\` is the default of an env-overridable address (a sibling service on this box); advisory only`
              : offRecord
              ? `${rel}:${i + 1} hardcoded \`${scheme}://${host}\` ${where}; reported so the address is on record`
              : `${rel}:${i + 1} hardcoded \`${scheme}://${host}\` in source — localhost leaks break every non-developer machine the moment this ships`,
            suggestion: offRecord
              ? 'Nothing to change unless this file is meant to reach a real service — then read the address from an env var so CI can point it elsewhere.'
              : 'Move the URL to a config file / env var (`process.env.API_BASE_URL`) with a documented default for local development. Guard any local-only fallback with `NODE_ENV !== "production"`.',
          });
          continue;
        }

        if (PRIVATE_IP_RE.test(host)) {
          issues += this._flag(result, `hardcoded-url:private-ip:${rel}:${i + 1}`, {
            severity: offRecord ? 'info' : 'error',
            file: rel,
            line: i + 1,
            host,
            kind: 'private-ip',
            // Same three-way wording as localhost above: the address in a test
            // is a fixture on record, not a LAN address that escaped — the
            // scanner's own code-scanning alerts on tests/ssrf.test.js said
            // "escaped into committed code" about 169.254.169.254, which is
            // link-local, not RFC1918, and is the test's subject (2026-09-05).
            message: offRecord
              ? `${rel}:${i + 1} hardcoded private / link-local URL \`${scheme}://${host}\` ${where}; reported so the address is on record`
              : `${rel}:${i + 1} hardcoded private / link-local URL \`${scheme}://${host}\` (RFC1918, 169.254/16 or loopback) — a developer's LAN address escaped into committed code`,
            suggestion: offRecord
              ? 'Nothing to change unless this file really targets a live private host — then read the address from an env var.'
              : 'Replace with a public hostname, a config/env var, or a service-discovery lookup. Never commit raw private IPs.',
          });
          continue;
        }

        if (INTERNAL_TLD_RE.test(host) || STAGING_HOST_RE.test(host)) {
          issues += this._flag(result, `hardcoded-url:internal-tld:${rel}:${i + 1}`, {
            severity: offRecord ? 'info' : 'warning',
            file: rel,
            line: i + 1,
            host,
            kind: 'internal-tld',
            message: offRecord
              ? `${rel}:${i + 1} hardcoded internal/staging URL \`${scheme}://${host}\` ${where}; reported so the address is on record`
              : `${rel}:${i + 1} hardcoded internal/staging URL \`${scheme}://${host}\` — \`.internal\`/\`.local\`/staging subdomains won't resolve for external users`,
            suggestion: offRecord
              ? 'Nothing to change unless this file really targets that host — then read it from an env var.'
              : 'Move the host to environment-specific config. Use env-driven base URLs so prod targets prod, staging targets staging, without code changes.',
          });
          continue;
        }

        // Non-TLS external URL in production code.
        if (scheme === 'http' && !offRecord) {
          issues += this._flag(result, `hardcoded-url:insecure-scheme:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            host,
            kind: 'insecure-scheme',
            message: `${rel}:${i + 1} hardcoded non-TLS \`http://${host}\` URL — downgrade/MITM risk, mixed-content in browsers, blocked by strict CSP`,
            suggestion: 'Use `https://`. If the target only serves HTTP (unlikely in 2026), wrap it in an HTTPS proxy or document the exception via a `// allow-http:` comment on the preceding line.',
          });
        }
      }
    }

    return issues;
  }

  /**
   * Retired hosts (#17804): `.gatetest.json` `retiredHosts` is flagged in EVERY
   * text file — YAML, JSON, shell, env, TOML, source — because the JS/TS string
   * scan above is blind to a retired address sitting in a config default. The
   * matcher and entry shape are src/core/retired-hosts.js. Prose (markdown,
   * docs/) and tests are scope, not severity: kept on record at info, one
   * check per file, never blocking. The list's own homes are exempt.
   */
  _scanRetiredHosts(result, config, projectRoot) {
    const entries = typeof config.get === 'function' ? config.get('retiredHosts') : undefined;
    if (!Array.isArray(entries) || entries.length === 0) return;
    const { compiled, invalid } = compileRetiredHosts(entries);
    for (const bad of invalid) {
      result.addCheck(`hardcoded-url:retired-host-invalid:${bad}`, false, {
        severity: 'warning',
        message: `.gatetest.json retiredHosts entry ${bad} is not a domain or IPv4 address — NOT checked`,
        suggestion: 'Use a bare host ("old.example.com"), an IPv4 literal, or { "host": "...", "replacement": "..." }.',
      });
    }
    if (compiled.length === 0) return;

    const files = this._collectFiles(projectRoot, ['*'], EXTRA_EXCLUDES);
    let scanned = 0;
    let issues = 0;
    for (const file of files) {
      const rel = repoRelative(projectRoot, file);
      if (RETIRED_LIST_HOMES.has(rel)) continue;
      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }
      if (content.includes('\0')) continue; // binary
      scanned += 1;
      const hits = findRetiredHostHits(content, compiled, (l) => this._isCommentLine(l));
      if (hits.length === 0) continue;
      const offRecord = this._isTestPath(rel) || PROSE_EXT_RE.test(rel) || /^docs\//.test(rel);
      issues += offRecord
        ? this._noteRetiredOffRecord(result, rel, hits)
        : this._flagRetired(result, rel, hits);
    }
    result.addCheck('hardcoded-url:retired-hosts-summary', true, {
      severity: 'info',
      message: `Retired-host scan: ${compiled.length} host(s) in .gatetest.json retiredHosts, ${scanned} file(s) read, ${issues} blocking issue(s)`,
    });
  }

  _flagRetired(result, rel, hits) {
    for (const h of hits) {
      this._flag(result, `hardcoded-url:retired-host:${rel}:${h.line}`, {
        severity: 'error',
        file: rel,
        line: h.line,
        message: `${rel}:${h.line} names retired host \`${h.text}\` (listed in .gatetest.json retiredHosts): ${h.src}`,
        suggestion: h.replacement
          ? `Point it at ${h.replacement}. A deliberate historical mention takes a \`retired-ok: <reason>\` comment on the line.`
          : 'Replace it with the live host. A deliberate historical mention takes a `retired-ok: <reason>` comment on the line.',
      });
    }
    return hits.length;
  }

  _noteRetiredOffRecord(result, rel, hits) {
    result.addCheck(`hardcoded-url:retired-host:${rel}`, true, {
      severity: 'info',
      file: rel,
      message: `${rel} names retired host(s) ${[...new Set(hits.map((h) => h.text))].join(', ')} on ${hits.length} line(s), in prose/docs or a test: on record, not blocking`,
    });
    return 0;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = HardcodedUrlModule;
