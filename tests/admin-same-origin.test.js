'use strict';
/**
 * GT-3.4 part 1: every mutating admin route is same-origin or explicitly exempt.
 *
 * tests/admin-route-guard.test.js proves the gate (requireAdminRouteAsync) refuses a
 * cross-origin write and passes a same-origin one. This file proves nothing
 * mutating can be left outside it, by omission:
 *
 *  - every route file under website/app/api/admin/** (plus the admin-only
 *    routes outside it) that exports POST / PUT / PATCH / DELETE lands in
 *    exactly one class below, found from the file tree, not a typed list;
 *  - each class has a source check that fires on a real handler and is shown
 *    to fail on a planted route that skips it (control pair);
 *  - the one cookie-authenticated route outside the gate (admin logout) is run
 *    for real: cross-origin refused 403, same-origin proceeds.
 *
 * Classes:
 *   gate    first statement of every mutating handler is requireAdminRouteAsync(req, { mutating: true }),
 *           with `fresh: true` (step-up) added on the destructive ones
 *   secrets requireAdminAsync(req, { mutating: true, ... }) from lib/secrets/http.ts (delegates to the gate)
 *   bearer  no cookie auth at all: a device bearer token or the CRON_SECRET authenticates the caller,
 *           so a browser cannot be made to send it cross-site
 *   login   POST /api/admin/auth: credentials are the password in the body, not a cookie; logout
 *           (DELETE) is cookie-authenticated and checks csrfOk itself
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const read = (p) => fs.readFileSync(p, 'utf8');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const MUTATING = ['POST', 'PUT', 'PATCH', 'DELETE'];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && e.name !== '.next') walk(p, out);
    } else out.push(p);
  }
  return out;
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/[^\n]*/gm, '')
    .replace(/([;{}(,)])[ \t]*\/\/[^\n]*/g, '$1');
}

/** Exported handlers of a route source: [{ method, params, body }]. */
function handlers(src) {
  const out = [];
  const re = /export async function (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\(([^)]*)\)[^{]*\{\n/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    out.push({ method: m[1], params: m[2], body: src.slice(start).split(/\nexport /)[0] });
  }
  return out;
}

const firstLines = (body) => body.replace(/^\s*try \{\s*/, '').trim().split('\n').map((l) => l.trim());

/** The checks per class. Each returns a list of problems (empty = fine). */
const CHECKS = {
  gate(src) {
    const problems = [];
    const hs = handlers(stripComments(src)).filter((h) => MUTATING.includes(h.method));
    if (!hs.length) problems.push('no mutating handler found');
    for (const h of hs) {
      const [a, b] = firstLines(h.body);
      if (!/^const refused = await requireAdminRouteAsync\(req, \{ mutating: true(, fresh: true)? \}\);$/.test(a || '')) {
        problems.push(`${h.method}: first statement is not the same-origin gate (${a})`);
      } else if (b !== 'if (refused) return refused;') problems.push(`${h.method}: refusal not returned`);
    }
    return problems;
  },
  secrets(src) {
    const problems = [];
    const hs = handlers(stripComments(src)).filter((h) => MUTATING.includes(h.method));
    if (!hs.length) problems.push('no mutating handler found');
    for (const h of hs) {
      const [a] = firstLines(h.body);
      if (!/^const refused = await requireAdminAsync\(req, \{ mutating: true\b[^}]*\}\);$/.test(a || '')) {
        problems.push(`${h.method}: first statement is not requireAdminAsync(req, { mutating: true }) (${a})`);
      }
    }
    return problems;
  },
  bearer(src) {
    const s = stripComments(src);
    return /\b(requireDeviceAuth|requireCronSecret|runOpsRoute|authorizedCron)\b/.test(s) && !/cookies\.get\(/.test(s)
      ? [] : ['no bearer-only authentication, or it reads a cookie'];
  },
};

// Routes outside app/api/admin that only the admin may call (same list as tests/admin-route-guard.test.js).
const EXTRA_ADMIN_ROUTES = [
  'website/app/api/watches/route.ts',
  'website/app/api/db/init/route.ts',
  'website/app/api/dissent/route.ts',
  'website/app/api/dashboard/intelligence/route.ts',
  'website/app/api/scan/history/route.ts',
  'website/app/api/heal/ssh/route.ts',
];
const LOGIN = 'website/app/api/admin/auth/route.ts';
const BEARER_ONLY_GET = 'website/app/api/admin/learning/cron/route.ts'; // GET-only cron trigger: not mutating-by-method

function classOf(file) {
  if (file === LOGIN) return 'login';
  if (/\/api\/admin\/app\//.test(file)) return 'bearer';
  if (/\/api\/admin\/(secrets|step-up)\b/.test(file)) return 'secrets';
  return 'gate';
}

const adminRoutes = walk(path.join(WEB, 'app', 'api', 'admin')).filter((f) => /route\.(ts|tsx|js)$/.test(f)).map(rel);
const allRoutes = [...adminRoutes, ...EXTRA_ADMIN_ROUTES];
const mutatingRoutes = allRoutes.filter((f) => handlers(stripComments(read(path.join(ROOT, f)))).some((h) => MUTATING.includes(h.method)));

describe('the mutating admin route inventory', () => {
  it('finds the routes (anti-vacuity) and reports the real count', () => {
    assert.ok(adminRoutes.length >= 30, `only ${adminRoutes.length} admin route files`);
    assert.ok(mutatingRoutes.length >= 25, `only ${mutatingRoutes.length} mutating admin route files`);
  });

  for (const file of mutatingRoutes) {
    const cls = classOf(file);
    if (cls === 'login') continue; // run for real below
    it(`${file} [${cls}]: every mutating handler refuses a cross-origin request or has no cookie auth`, () => {
      assert.deepEqual(CHECKS[cls](read(path.join(ROOT, file))), []);
    });
  }

  it('the one non-mutating cron route is GET-only (so its exemption is not hiding a write)', () => {
    const hs = handlers(stripComments(read(path.join(ROOT, BEARER_ONLY_GET))));
    assert.deepEqual(hs.map((h) => h.method), ['GET']);
    assert.match(read(path.join(ROOT, BEARER_ONLY_GET)), /CRON_SECRET/);
  });
});

describe('planted controls: a route that skips its check fails the structural test', () => {
  const planted = (decl, first) =>
    `import { NextRequest, NextResponse } from "next/server";\n${decl} {\n  ${first}\n  return NextResponse.json({ ok: true });\n}\n`;

  it('gate: the real shape passes; no gate, a read-only gate, and a gate whose refusal is dropped all fail', () => {
    const good = 'const refused = await requireAdminRouteAsync(req, { mutating: true });\n  if (refused) return refused;';
    assert.deepEqual(CHECKS.gate(planted('export async function POST(req: NextRequest)', good)), []);
    assert.notDeepEqual(CHECKS.gate(planted('export async function POST(req: NextRequest)', 'await doWork();')), []);
    assert.notDeepEqual(CHECKS.gate(planted('export async function DELETE(req: NextRequest)', 'const refused = await requireAdminRouteAsync(req);\n  if (refused) return refused;')), []);
    assert.notDeepEqual(CHECKS.gate(planted('export async function PUT(req: NextRequest)', 'const refused = await requireAdminRouteAsync(req, { mutating: true });\n  doWork();')), []);
  });

  it('gate: a GET-only file has nothing to check and is reported, not passed silently', () => {
    assert.deepEqual(CHECKS.gate(planted('export async function GET(req: NextRequest)', 'x();')), ['no mutating handler found']);
  });

  it('secrets: requireAdminAsync with mutating passes; without it fails', () => {
    const d = 'export async function POST(req: NextRequest)';
    assert.deepEqual(CHECKS.secrets(planted(d, 'const refused = await requireAdminAsync(req, { mutating: true, fresh: true });')), []);
    assert.notDeepEqual(CHECKS.secrets(planted(d, 'const refused = await requireAdminAsync(req);')), []);
  });

  it('bearer: a device-bearer route passes; one with no auth, or one reading a cookie, fails', () => {
    const d = 'export async function POST(req: NextRequest)';
    assert.deepEqual(CHECKS.bearer(planted(d, 'return runOpsRoute(req, requireDeviceAuth);')), []);
    assert.notDeepEqual(CHECKS.bearer(planted(d, 'doWork();')), []);
    assert.notDeepEqual(CHECKS.bearer(planted(d, 'requireDeviceAuth(); req.cookies.get("gt_admin");')), []);
  });

  it('the inventory classifies a new file by its path, so it cannot dodge the gate class', () => {
    assert.equal(classOf('website/app/api/admin/newthing/route.ts'), 'gate');
    assert.equal(classOf('website/app/api/admin/secrets/x/route.ts'), 'secrets');
    assert.equal(classOf('website/app/api/admin/app/x/route.ts'), 'bearer');
  });
});

describe('admin logout (DELETE /api/admin/auth) is same-origin only', () => {
  const withHeaders = (h) => ({ headers: new Headers(h) });

  function load(csrfResult) {
    const respJson = (body, init = {}) => {
      const headers = new Map();
      return { body, status: init.status ?? 200, headers: { set: (k, v) => headers.set(k, v), append: (k, v) => headers.set(k, headers.has(k) ? headers.get(k) + ', ' + v : v), get: (k) => headers.get(k) }, sent: headers, init };
    };
    return loadTsRoute('app/api/admin/auth/route.ts', {
      'next/server': { NextResponse: { json: respJson } },
      '@/app/lib/admin-auth': { verifyAdminPassword: () => false, buildAdminClearCookieHeader: () => 'gt_admin=; Max-Age=0' },
      '@/app/lib/admin-session': { issueAdminSession: async () => null, buildAdminSessionCookieHeader: () => 'gatetest_admin_session=x', buildAdminSessionClearCookieHeader: () => 'gatetest_admin_session=; Max-Age=0', revokeCurrentAdminSession: async () => true, customerAdminClearCookieHeader: () => null },
      '@lib/client-ip': { clientIp: () => '1.2.3.4', clientKey: () => '1.2.3.4' },
      '@/app/lib/admin-lockout': { checkLockout: async () => ({ locked: false }), recordFailure: async () => {}, recordSuccess: async () => {}, recordLockedRejection: async () => {}, LOCKOUT_MS: 1 },
      '@/app/lib/password-auth-http': { csrfOk: csrfResult },
    });
  }

  it('the stand-in is the real csrfOk: the route imports it from password-auth-http', () => {
    assert.match(read(path.join(ROOT, LOGIN)), /import \{ csrfOk \} from "@\/app\/lib\/password-auth-http";/);
  });

  it('cross-origin logout is refused 403 and does not clear the cookie', async () => {
    const route = load(() => false);
    const r = await route.DELETE(withHeaders({ 'sec-fetch-site': 'cross-site' }));
    assert.equal(r.status, 403);
    assert.deepEqual(r.body, { error: 'cross_origin' });
    assert.equal(r.sent.get('Set-Cookie'), undefined);
  });

  it('same-origin logout proceeds and clears the cookie', async () => {
    const route = load(() => true);
    const r = await route.DELETE(withHeaders({ 'sec-fetch-site': 'same-origin' }));
    assert.equal(r.status, 200);
    assert.match(r.sent.get('Set-Cookie'), /Max-Age=0/);
  });

  it('end to end with the real checkSameOrigin: cross-site refused, same-origin passes, no evidence refused', () => {
    process.env.NEXT_PUBLIC_BASE_URL = 'https://gatetest.example';
    const policy = require(path.join(WEB, 'app', 'lib', 'password-auth-policy.js'));
    const ok = (h) => policy.checkSameOrigin({ origin: h.origin || null, secFetchSite: h['sec-fetch-site'] || null, host: h.host || null }, 'https://gatetest.example').ok;
    assert.equal(ok({ 'sec-fetch-site': 'cross-site' }), false);
    assert.equal(ok({ 'sec-fetch-site': 'same-origin' }), true);
    assert.equal(ok({}), false);
  });

  it('login POST stays outside the check on purpose: the ops screenshot script logs in server-to-server with no Origin', () => {
    const src = stripComments(read(path.join(ROOT, LOGIN)));
    const post = handlers(src).find((h) => h.method === 'POST');
    assert.ok(post && !/csrfOk/.test(post.body), 'POST /api/admin/auth must not be cookie-authenticated');
    assert.match(read(path.join(ROOT, 'scripts', 'ops', 'admin-screenshots.js')), /\/api\/admin\/auth/);
  });
});
