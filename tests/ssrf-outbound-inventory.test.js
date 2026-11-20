'use strict';

/**
 * Zero-trust SSRF invariant (CLAUDE.md "Zero-Trust Security Invariants"): every outbound call on
 * a customer- or request-controlled URL is guarded, the internal mesh range is named in the deny
 * list, and a NEW outbound call on a variable URL cannot land without either a guard or a reviewed
 * exemption.
 *
 * Part 1: the range list (decimal / octal / hex IPv4, IPv6 equivalents, IPv4-mapped, the mesh).
 * Part 2: the inventory. Every outbound call on a non-literal URL in src/, bin/ and website/app
 *   sits in a file that uses the one guard, or in EXEMPT with the evidence it is a fixed host.
 * Part 3: behaviour. Each fixed call site refuses a loopback target and never requests it, beside
 *   the same fixture being reached when the guard is explicitly opened (Doctrine 3 control pair).
 *
 * DNS rebinding between the check and the connect is NOT closed for fetch-based callers (no
 * per-request lookup hook without an undici dependency, decision D-AU, Craig's); node:http
 * callers are closed by guardedLookup. Said here so a pass is never read as more than it is.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const {
  isPrivateOrReservedIp, isInternalMeshAddress, isMetadataAddress, resolveAndValidateUrl, makeGuardedLookup, literalHostBlockReason,
} = require('../src/core/ssrf-guard');
const { variableCallSites, firstArgument, isFixedUrl, isClientFile } = require('./helpers/outbound-call-sites');

const ROOT = path.join(__dirname, '..');

describe('range list: refused addresses', () => {
  const REFUSED = [
    '10.77.0.5', '10.77.0.0', '10.77.0.255', '::ffff:10.77.0.5', '::ffff:a4d:5', '64:ff9b::a4d:5', '2002:a4d:5::1',
    '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '127.1.2.3', '0.0.0.0',
    '169.254.169.254', '169.254.0.1', '100.100.100.200', '100.64.0.1',
    '::1', '[::1]', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'febf::1', '::ffff:127.0.0.1', '::ffff:7f00:1',
    '::ffff:169.254.169.254', '::ffff:192.168.0.1', 'fd00:ec2::254', '0:0:0:0:0:0:0:1',
  ];
  for (const ip of REFUSED) {
    it(`refuses ${ip}`, () => assert.equal(isPrivateOrReservedIp(ip.replace(/^\[|\]$/g, '')), true));
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.255.255', '11.0.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    it(`control: still allows the public address ${ip}`, () => assert.equal(isPrivateOrReservedIp(ip), false));
  }
  it('names the mesh on its own: 10.77.0.0/24 only, in every spelling', () => {
    for (const ip of ['10.77.0.5', '::ffff:10.77.0.5', '::ffff:a4d:5', '[::ffff:10.77.0.5]']) assert.equal(isInternalMeshAddress(ip), true, ip);
    for (const ip of ['10.77.1.5', '10.76.0.5', '10.0.0.5', '93.184.216.34', 'garbage', '']) assert.equal(isInternalMeshAddress(ip), false, ip);
  });
  it('the mesh is never exempt, even for an address a caller explicitly allows', async () => {
    const lookup = (_h, _o, cb) => cb(null, [{ address: '10.77.0.5', family: 4 }]);
    const allowed = await new Promise((resolve) => makeGuardedLookup({ allowAddresses: ['10.77.0.5'], lookup })('mesh.example.org', { all: true }, (err) => resolve(err)));
    assert.match(String(allowed && allowed.message), /resolves-to-private-address/);
    const lookup2 = (_h, _o, cb) => cb(null, [{ address: '10.0.0.9', family: 4 }]);
    const control = await new Promise((resolve) => makeGuardedLookup({ allowAddresses: ['10.0.0.9'], lookup: lookup2 })('x.example.org', { all: true }, (err) => resolve(err)));
    assert.equal(control, null, 'control: an ordinary allowed private address is still allowed, so the mesh refusal is the mesh rule');
  });
  it('the metadata address is named and refused', () => {
    assert.equal(isMetadataAddress('169.254.169.254'), true);
    assert.equal(isMetadataAddress('::ffff:169.254.169.254'), true);
  });
});

describe('range list: non-canonical IPv4 spellings of a URL host', () => {
  const RESOLVER = { lookup: async (host) => [{ address: host, family: host.includes(':') ? 6 : 4 }] };
  const SPELLINGS = [
    'http://2130706433/', 'http://0177.0.0.1/', 'http://0x7f000001/', 'http://0x7f.0.0.1/', 'http://127.1/',
    'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:10.77.0.5]/', 'http://10.77.0.5/', 'http://169.254.169.254/latest/meta-data/',
    'http://[fe80::1]/', 'http://[fc00::1]/', 'http://169.254.169.254.:80/', 'http://0251.0376.0251.0376/', 'http://2852039166/',
  ];
  for (const u of SPELLINGS) {
    it(`refuses ${u}`, async () => {
      const out = await resolveAndValidateUrl(u, { _dnsAdapter: RESOLVER });
      assert.equal(out.ok, false, `${u} must be refused`);
    });
  }
  it('control: a public literal and a public name are accepted by the same path', async () => {
    assert.equal((await resolveAndValidateUrl('http://93.184.216.34/', { _dnsAdapter: RESOLVER })).ok, true);
    assert.equal((await resolveAndValidateUrl('https://example.org/', { _dnsAdapter: { lookup: async () => [{ address: '93.184.216.34', family: 4 }] } })).ok, true);
  });
  it('literalHostBlockReason covers the node-socket path with the same spellings', () => {
    for (const h of ['127.0.0.1', '[::1]', '10.77.0.5', '[::ffff:10.77.0.5]', '169.254.169.254']) assert.ok(literalHostBlockReason(h), h);
    assert.equal(literalHostBlockReason('93.184.216.34'), null);
  });
});

describe('inventory scanner (positive and negative controls)', () => {
  it('flags a variable URL and passes a fixed one', () => {
    assert.equal(isFixedUrl('"https://api.github.com/user"'), true);
    assert.equal(isFixedUrl('`https://api.github.com/repos/${x}`'), true);
    assert.equal(isFixedUrl('`${base}/x`'), false);
    assert.equal(isFixedUrl('url'), false);
    assert.equal(firstArgument('url, { a: 1 })', 0), 'url');
    assert.equal(firstArgument('`${a(1, 2)}/x`, {})', 0), '`${a(1, 2)}/x`');
  });
  it('skips client components', () => {
    assert.equal(isClientFile('"use client";\nfetch(x)'), true);
    assert.equal(isClientFile('const a = 1;\n"use client";'), false);
  });
  it('finds the sites this test exists to police (the scanner is not silent)', () => {
    const sites = variableCallSites();
    assert.ok(sites.length > 50, `expected the scanner to find the repo's outbound calls, found ${sites.length}`);
    assert.ok(sites.some((s) => s.file === 'src/core/screenshot-capture.js'), 'a known browser-guarded caller must appear');
  });
});

/** File-level evidence for the two call kinds a guard wraps rather than replaces. */
const BROWSER_GUARD = /guardBrowser(?:Context)?\(/; // page.goto: every request is routed through the guard
const LOOKUP_GUARD = /guardedLookup|NODE_EGRESS_GUARD|makeGuardedLookup|literalHostBlockReason/; // node:http: connect-time lookup

/**
 * A URL derived from the request is the Host header in disguise (CLAUDE.md: never trust Host). No
 * exemption may rest on "own origin" while the file builds a URL from one of these.
 */
const HOST_DERIVED = /new URL\([^)]*,\s*req(?:uest)?\.(?:url|nextUrl)|nextUrl\.origin|headers\.get\(\s*["'](?:x-forwarded-host|host)["']\s*\)|headers\.host\b|x-forwarded-host/i;

const VENDOR = 'fixed vendor host named in the call (api.stripe.com / api.github.com / slack.com / the configured AI endpoint)';
const OWN = "the platform's own origin from site-url.js (siteUrl() / SITE_URL), not request-controlled";
const OPERATOR = 'operator deploy environment variable or constant, never request or customer input';
const CLIENT = 'same-origin relative path from a browser helper, not server egress';
const DOC = 'code sample inside page copy, not an executed call';
const SIBLING = 'sibling registry constants (platform-siblings.js)';
const REGISTRY = 'package registry host built in the file';
const PINNED = 'connects through a lookup pinned to an address vetted just before (pinnedLookup), estate probe';
const OSV = 'OSV batch endpoint constant (OSV_BATCH_URL)';

/**
 * [file, call, first argument (whitespace collapsed, 60 chars), evidence, how many such calls].
 * One row per call site shape: a second identical call, or any new call, in the same file is NOT
 * covered and fails the inventory until it is guarded or reviewed and listed here.
 */
const EXEMPT_SITES = [
  ["src/modules/estate-helpers.js", "https.request(", "{ method: 'GET', host, path: '/', agent: null, // not `false", PINNED, 1],
  ["src/app-server.js", "https.request(", "options", VENDOR, 1],
  ["src/core/ai-fix-engine.js", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["src/core/bidirectional-test-gate.js", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["src/core/cli-fix-orchestrator.js", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["src/core/doctor.js", "fetch(", "anthropicApiUrl()", VENDOR, 1],
  ["src/core/github-bridge.js", "https.request(", "options", VENDOR, 1],
  ["src/core/noise-remote.js", "fetch(", "url", OPERATOR, 1],
  ["src/modules/agentic.js", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["src/modules/ai-review.js", "https.request(", "options", VENDOR, 1],
  ["src/modules/architecture-drift.js", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["src/modules/fake-fix-detector.js", "https.request(", "options", VENDOR, 1],
  ["src/modules/intent-verification.js", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["src/modules/regression-predictor.js", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["src/modules/visual-regression.js", "https.request(", "{ hostname: 'slack.com', path: '/api/files.upload', method: ", VENDOR, 1],
  ["src/runtime/cache-manager.js", "https.request(", "{ hostname, path, method: opts.method || 'POST', port: opts.", VENDOR, 1],
  ["bin/gatetest-mcp.mjs", "fetch(", "`${GATETEST_MCP_BASE}/api/mcp/validate`", OPERATOR, 1],
  ["bin/gatetest-mcp.mjs", "fetch(", "anthropicApiUrl()", OPERATOR, 1],
  ["bin/gatetest-mcp.mjs", "fetch(", "`${API_BASE_URL}${path}`", OPERATOR, 1],
  ["website/app/admin/(console)/_ui/stepup-client.ts", "fetch(", "url", CLIENT, 1],
  ["website/app/admin/secrets/api.ts", "fetch(", "path", CLIENT, 1],
  ["website/app/api/admin/health/route.ts", "https.request(", "options", VENDOR, 2],
  ["website/app/api/admin/platform-siblings/route.ts", "fetch(", "url", 'sibling registry constants (platform-siblings.js)', 1],
  ["website/app/api/admin/triage/route.ts", "fetch(", "url", OWN, 1],
  ["website/app/api/checkout/route.ts", "https.request(", "options", VENDOR, 1],
  ["website/app/api/events/push/route.ts", "fetch(", "url", OWN, 1],
  ["website/app/api/github/admin-callback/route.ts", "https.request(", "options", VENDOR, 1],
  ["website/app/lib/admin-build-status.ts", "fetch(", "url", OPERATOR, 1], // the git host base URL (MERJAX_BASE_URL) + a fixed repo path
  ["website/app/lib/health-deep.ts", "fetch(", "url", OPERATOR, 1],
  ["website/app/api/scan/ci-fix/route.ts", "fetch(", "`${GH_API}/repos/${GATETEST_REPO}/actions/workflows/${REMOTE", VENDOR, 1],
  ["website/app/api/scan/fix/route.ts", "https.request(", "options", VENDOR, 1],
  ["website/app/api/scan/fix/route.ts", "fetch(", "anthropicApiUrl()", VENDOR, 1],
  ["website/app/api/scan/fix/stream/route.ts", "fetch(", "innerUrl", OWN, 1],
  ["website/app/api/scan/fleet/route.ts", "fetch(", "`${baseUrl}/api/scan/run`", OWN, 1],
  ["website/app/api/scan/run/route.ts", "https.request(", "options", VENDOR, 1],
  ["website/app/api/scan/server-fix/route.ts", "https.request(", "{ hostname: anthropicEndpoint().hostname, port: anthropicEnd", VENDOR, 1],
  ["website/app/api/scan/status/route.ts", "https.request(", "{ hostname: \"api.stripe.com\", port: 443, path, method: \"GET\"", VENDOR, 1],
  ["website/app/api/slack/events/route.ts", "fetch(", "healthUrl", OWN, 1],
  ["website/app/api/slack/events/route.ts", "fetch(", "`${BASE_URL}/api/v1/scan`", OWN, 1],
  ["website/app/api/stripe-webhook/route.ts", "https.request(", "options", VENDOR, 1],
  ["website/app/api/watches/tick/route.ts", "fetch(", "anthropicApiUrl()", OWN, 1],
  ["website/app/api/watches/tick/route.ts", "fetch(", "`${baseUrl}${path}`", OWN, 1],
  ["website/app/lib/watch-tick-calls.js", "fetch(", "`${baseUrl}/api/scan/server`", OWN, 1],
  ["website/app/lib/watch-tick-calls.js", "fetch(", "`${baseUrl}/api/scan/run`", OWN, 1],
  ["website/app/lib/watch-tick-calls.js", "fetch(", "`${baseUrl}/api/scan/fix`", OWN, 1],
  ["website/app/compare/snyk/page.tsx", "fetch(", "req.query.url", DOC, 1],
  ["website/app/components/howitworks/modules-data.ts", "fetch(", "req.query.url", DOC, 1],
  ["website/app/docs/api/page.tsx", "fetch(", "\"${SITE_URL}/api/v1/scan\"", DOC, 1],
  ["website/app/find/cwe-catalog.ts", "fetch(", "req.query.url", DOC, 1],
  ["website/app/fixes/page.tsx", "fetch(", "`${base}/api/fixes?page=${page}`", OWN, 1],
  ["website/app/fixes/page.tsx", "fetch(", "`${base}/api/fixes?stats=1`", OWN, 1],
  ["website/app/lib/admin-fetch.ts", "fetch(", "endpoint", CLIENT, 1],
  ["website/app/lib/billing-portal.js", "https.request(", "{ hostname: 'api.stripe.com', port: 443, path, method, heade", VENDOR, 1],
  ["website/app/lib/full-report-auth-core.js", "https.request(", "{ hostname: 'api.stripe.com', port: 443, path: `/v1/checkout", VENDOR, 1],
  ["website/app/lib/github-app.ts", "https.request(", "options", VENDOR, 1],
  ["website/app/lib/gluecron-client.ts", "fetch(", "url", OPERATOR, 1],
  ["website/app/lib/mail-transport.js", "https.request(", "{ hostname: target.hostname, port: target.port || 443, path:", OPERATOR, 1],
  ["website/app/lib/openai-client.ts", "fetch(", "ENDPOINT", VENDOR, 1],
  ["website/app/lib/ops-app/http.ts", "fetch(", "resolveSiblingUrl(sibling)", 'sibling registry constants (platform-siblings.js)', 1],
  ["website/app/lib/public-status-collect.ts", "fetch(", "siteUrl(\"/api/mcp\")", OWN, 1],
  ["website/app/lib/scan-executor.ts", "https.request(", "options", VENDOR, 1],
  ["website/app/lib/scan-modules/ai.ts", "https.request(", "{ host: anthropicEndpoint().hostname, port: anthropicEndpoin", VENDOR, 1],
  ["website/app/lib/scan-modules/dependencies.ts", "fetch(", "url", 'package registry hosts (registry.npmjs.org, api.osv.dev) built in the file', 1],
  ["website/app/lib/scan-modules/supply-chain.ts", "fetch(", "url", 'package registry host (registry.npmjs.org) built in the file', 1],
  ["website/app/lib/vercel-analytics-client.js", "fetch(", "`${VERCEL_API_BASE}/v6/deployments?${params}`", VENDOR, 1],
  ["website/app/lib/vercel-analytics-client.js", "fetch(", "`${VERCEL_API_BASE}/v1/deployments/${dep.uid}/events?${event", VENDOR, 1],
  ["website/app/lib/vercel-analytics-client.js", "fetch(", "`${VERCEL_API}/v1/web-analytics/vitals?${params}`", VENDOR, 1],
  ["website/app/lib/vercel-analytics-client.js", "fetch(", "`${VERCEL_API}/v6/deployments?${params}`", VENDOR, 1],
  ["website/app/score/[owner]/[repo]/page.tsx", "fetch(", "`${base}/api/score?owner=${owner}&repo=${repo}${host ? `&hos", OWN, 1],

];

const norm = (arg) => arg.replace(/\s+/g, ' ').slice(0, 60);
const siteKey = (file, call, arg) => `${file}\u0000${call}\u0000${arg}`;

/** Sites that still need a per-site verdict: the guard-wrapped kinds are covered at file level. */
function sitesNeedingVerdict(sites, text) {
  return sites.filter((s) => {
    if (s.call === '.goto(') return !BROWSER_GUARD.test(text(s.file));
    if (!s.call.startsWith('fetch')) return !LOOKUP_GUARD.test(text(s.file));
    return true; // a raw fetch( is never a guarded call: guardedFetch( is a different token
  });
}

describe('inventory: every outbound call on a variable URL is guarded or a reviewed fixed host, per call site', () => {
  const sites = variableCallSites();
  const text = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const need = sitesNeedingVerdict(sites, text);
  const counts = new Map();
  for (const s of need) counts.set(siteKey(s.file, s.call, norm(s.arg)), (counts.get(siteKey(s.file, s.call, norm(s.arg))) || 0) + 1);
  const listed = new Map(EXEMPT_SITES.map(([f, c, a, , n]) => [siteKey(f, c, a), n]));

  it('no call site is unlisted or more numerous than reviewed (guard it, or review and list it)', () => {
    const extra = [...counts].filter(([k, n]) => (listed.get(k) || 0) < n).map(([k, n]) => `${k.split('\u0000').join(' | ')} x${n}`);
    assert.deepEqual(extra, [], 'outbound call(s) on a variable URL with no guard and no per-site exemption: use src/core/guarded-fetch.js (fetch), NODE_EGRESS_GUARD (node:http) or guardBrowser (Playwright)');
  });
  it('no exemption is stale (a row with no call site, or more rows than calls, is noise)', () => {
    const stale = [...listed].filter(([k, n]) => (counts.get(k) || 0) !== n).map(([k]) => k.split('\u0000').join(' | '));
    assert.deepEqual(stale, []);
  });
  it('control: one exempt call does not cover a second, different call in the same file', () => {
    const fake = [{ file: 'website/app/api/checkout/route.ts', call: 'fetch(', arg: 'userUrl', line: 1 }];
    const fakeNeed = sitesNeedingVerdict(fake, () => 'const x = 1;');
    const k = siteKey(fake[0].file, fake[0].call, norm(fake[0].arg));
    assert.equal(fakeNeed.length, 1);
    assert.equal(listed.has(k), false, 'a new call shape in an exempt file must not match any row');
    assert.ok([...listed.keys()].some((key) => key.startsWith('website/app/api/checkout/route.ts')), 'control: the file does have a row, for its own call');
    const dup = [...counts].find(([key]) => listed.has(key));
    assert.ok(dup && listed.get(dup[0]) === dup[1], 'control: the reviewed call matches its row exactly');
  });
  it('control: the check fires on an unguarded file and passes a guarded one', () => {
    const goto = [{ file: 'x.js', call: '.goto(', arg: 'url', line: 1 }];
    assert.equal(sitesNeedingVerdict(goto, () => 'await page.goto(url)').length, 1);
    assert.equal(sitesNeedingVerdict(goto, () => 'guardBrowser(b, true); await page.goto(url)').length, 0);
    const req = [{ file: 'x.js', call: 'https.request(', arg: 'o', line: 1 }];
    assert.equal(sitesNeedingVerdict(req, () => 'https.request(o)').length, 1);
    assert.equal(sitesNeedingVerdict(req, () => 'https.request({ lookup: guardedLookup })').length, 0);
  });
  it('no exempt file builds an origin from the request (Host header, req.url, nextUrl.origin, x-forwarded-host)', () => {
    const files = [...new Set(EXEMPT_SITES.map((r) => r[0]))];
    const bad = files.filter((f) => HOST_DERIVED.test(text(f)));
    assert.deepEqual(bad, []);
  });
  it('no site exempted as own-origin or operator-owned passes request input in its URL', () => {
    const bad = EXEMPT_SITES.filter(([, , arg, why]) => (why === OWN || why === OPERATOR) && /\breq\b|\brequest\b|searchParams|headers/.test(arg));
    assert.deepEqual(bad, []);
  });
  it('control: the host-derived detector fires on each Host-derived shape and not on a query read', () => {
    for (const bad of [
      'const u = new URL("/api/scan/fix", req.url).toString();',
      'const b = process.env.X || req.nextUrl.origin;',
      'const h = req.headers.get("host");',
      "const h = req.headers.get('x-forwarded-host');",
    ]) assert.equal(HOST_DERIVED.test(bad), true, bad);
    for (const ok of ['const { searchParams } = new URL(req.url);', 'const b = siteUrl();']) assert.equal(HOST_DERIVED.test(ok), false, ok);
  });
  it('the self-calls the reviewer found use siteUrl(), never the request', () => {
    for (const f of ['website/app/api/events/push/route.ts', 'website/app/api/webhook/route.ts', 'website/app/api/scan/fix/stream/route.ts']) {
      const t = text(f);
      assert.match(t, /siteUrl\(|SITE_URL|selfCallOrigin\(/, f);
      assert.doesNotMatch(t, HOST_DERIVED, f);
    }
  });
  it('the Slack response_url is host-pinned and never fetched raw', () => {
    const src = text('website/app/api/slack/events/route.ts');
    assert.doesNotMatch(src, /fetch\(\s*responseUrl/);
    assert.match(src, /hooks\.slack\.com/);
    assert.match(src, /guardedFetch/);
  });
  it('no second private-range list: the retired string-prefix blocklists are gone', () => {
    for (const f of ['website/app/api/scan/recommend/route.ts', 'website/app/api/v1/scans/route.ts', 'src/core/live-probe-runner.js']) {
      assert.doesNotMatch(text(f), /startsWith\(["']192\.168\.|test\(h\)\) return true/, `${f} must import the shared guard, not carry its own list`);
    }
  });
});

describe('behaviour: guarded call sites refuse loopback and never request it', () => {
  let server;
  let port;
  let hits;
  before(async () => {
    server = http.createServer((req, res) => { hits += 1; res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });
  after(() => { server.close(); });
  beforeEach(() => { hits = 0; });

  it('Slack webhook delivery (slack-notifier): https loopback refused, http refused, a public literal is delivered', async () => {
    const { postToWebhook } = require('../website/app/lib/slack-notifier');
    const refused = await postToWebhook(`https://127.0.0.1:${port}/hook`, [], 't');
    assert.equal(refused.ok, false);
    assert.match(refused.error, /webhook refused \(/);
    const mesh = await postToWebhook('https://10.77.0.5/hook', [], 't');
    assert.match(mesh.error, /webhook refused \(/);
    const meta = await postToWebhook('https://169.254.169.254/latest/meta-data/', [], 't');
    assert.match(meta.error, /refused/);
    const plain = await postToWebhook(`http://127.0.0.1:${port}/hook`, [], 't');
    assert.match(plain.error, /https/);
    assert.equal(hits, 0, 'the loopback fixture was never requested');
    const realFetch = globalThis.fetch;
    let requested = null;
    globalThis.fetch = async (u) => { requested = String(u); return new Response('ok', { status: 200 }); };
    try {
      const sent = await postToWebhook('https://93.184.216.34/hook', [], 't');
      assert.equal(sent.ok, true, 'control: a public webhook is delivered');
      assert.equal(requested, 'https://93.184.216.34/hook');
    } finally { globalThis.fetch = realFetch; }
  });

  it('Slack webhook does not follow a redirect into the network', async () => {
    const { postToWebhook } = require('../website/app/lib/slack-notifier');
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (u) => { calls.push(String(u)); return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${port}/x` } }); };
    try {
      const out = await postToWebhook('https://93.184.216.34/hook', [], 't');
      assert.equal(out.ok, false);
      assert.deepEqual(calls, ['https://93.184.216.34/hook']);
    } finally { globalThis.fetch = realFetch; }
  });

  it('cache purge webhook: loopback refused by default, reached only with the explicit opt-in', async () => {
    const CacheManager = require('../src/runtime/cache-manager');
    const refused = { actions: [] };
    await new CacheManager({ purgeWebhook: `http://127.0.0.1:${port}/purge` })._flushWebhook('https://example.org/', refused);
    assert.equal(refused.actions[0].success, false);
    assert.match(refused.actions[0].message, /resolves-to-private-address|refused/);
    assert.equal(hits, 0);
    const opened = { actions: [] };
    await new CacheManager({ purgeWebhook: `http://127.0.0.1:${port}/purge`, allowPrivateWebhook: true })._flushWebhook('https://example.org/', opened);
    assert.equal(opened.actions[0].success, true, 'control: the same fixture is reached when the operator opts in');
    assert.equal(hits, 1);
  });

  it('visual-regression Slack webhook: loopback refused when hosted, reached when the CLI says hosted === false', async () => {
    const VisualRegression = require('../src/modules/visual-regression');
    const args = { platform: 'p', route: '/', viewport: { name: 'v' }, diffPercent: 1, threshold: 0.1, moduleCfg: { slackWebhook: `http://127.0.0.1:${port}/s` } };
    const hosted = new VisualRegression(); hosted.hosted = true;
    await hosted._notifySlack(args);
    assert.equal(hits, 0);
    const local = new VisualRegression(); local.hosted = false;
    await local._notifySlack(args);
    assert.equal(hits, 1, 'control: the same webhook is reached on the operator machine');
  });

  for (const [label, file, method, call] of [
    ['wp-exposed-files probe', '../src/modules/wp-exposed-files', '_defaultProbe', (m, u) => m._defaultProbe(u, { timeoutMs: 3000 })],
    ['wp-backup-validation probe', '../src/modules/wp-backup-validation', '_defaultProbe', (m, u) => m._defaultProbe(u, { timeoutMs: 3000 })],
    ['wp-xmlrpc-exposed fetch', '../src/modules/wp-xmlrpc-exposed', '_defaultFetch', (m, u) => m._defaultFetch(u, { timeoutMs: 3000 })],
    ['wp-user-enumerate manual fetch', '../src/modules/wp-user-enumerate', '_defaultFetch', (m, u) => m._defaultFetch(u, { timeoutMs: 3000, redirect: 'manual' })],
    ['wp-admin-protection manual fetch', '../src/modules/wp-admin-protection', '_defaultFetch', (m, u) => m._defaultFetch(u, { timeoutMs: 3000, redirect: 'manual' })],
  ]) {
    it(`${label}: first hop validated (hosted refuses loopback; CLI hosted === false reaches it)`, async () => {
      const Mod = require(file);
      assert.equal(typeof Mod.prototype[method], 'function');
      const hosted = new Mod(); hosted.hosted = true;
      await assert.rejects(() => call(hosted, `http://127.0.0.1:${port}/x`), /refused to fetch/);
      const unset = new Mod();
      await assert.rejects(() => call(unset, `http://127.0.0.1:${port}/x`), /refused to fetch/);
      assert.equal(hits, 0, 'the loopback fixture was never requested');
      const local = new Mod(); local.hosted = false;
      await call(local, `http://127.0.0.1:${port}/x`);
      assert.equal(hits >= 1, true, 'control: the same fixture is reached when the module is told it runs on the operator machine');
    });
  }

  it('scan/recommend and v1/scans validate through the shared guard (mesh, IPv6 and numeric hosts refused)', async () => {
    for (const u of ['http://10.77.0.5/', 'http://[::1]/', 'http://2130706433/', 'http://[::ffff:10.77.0.5]/']) {
      assert.equal((await resolveAndValidateUrl(u)).ok, false, u);
    }
  });
});
