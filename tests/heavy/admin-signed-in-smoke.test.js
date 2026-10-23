'use strict';
/**
 * SIGNED-IN ADMIN SMOKE TEST (issue #691, item 4).
 *
 * Builds the real website, starts it, logs in with a test password, then
 * requests every /admin/* page and every /api/admin/* "index" route (the
 * GET routes with no required parameters — a POST-only mutation route or
 * one that needs a query the operator would supply, like
 * /api/admin/hn-launch/poll?storyId=, isn't an "index" route and is out of
 * scope here) — so an unreachable page or a route that 500s fails CI
 * instead of being noticed by an operator first.
 *
 * PAGES are asserted strictly 200: none of them do server-side DB work (the
 * heavy lifting happens client-side, behind their own fetches), so a real
 * failure here is a real regression regardless of environment.
 *
 * API routes are asserted 200 OR 503 with a "not configured" body — never
 * 500+. This environment (and this repo's CI, which sets no DATABASE_URL —
 * see .github/workflows/ci.yml) has no live Postgres, and this codebase's
 * own convention (audit-log/route.ts's documented "DEGRADATION: If
 * DATABASE_URL is unset, returns 503" behaviour) treats a missing DB as a
 * graceful, reported degradation rather than a crash. Several routes were
 * fixed in this same change to follow that convention consistently
 * (compliance-status.ts, keys/route.ts, metrics/launch/route.ts,
 * stats/route.ts all threw/500'd on a missing DATABASE_URL before this).
 * A genuine 500 anywhere still fails the test.
 *
 * Every admin API route — github-profiles included, which used to demand
 * the plaintext password in a header instead — authenticates with the
 * session cookie through requireAdminRoute (website/app/lib/admin-guard.ts),
 * so the cookie alone is sent.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');

const REPO = path.join(__dirname, '..', '..');
const WEBSITE = path.join(REPO, 'website');
const BUILD_TIMEOUT_MS = 300_000;
const START_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;

const TEST_PASSWORD = 'gatetest-smoke-691-' + Math.random().toString(36).slice(2);

const PAGES = [
  '/admin',
  '/admin/health',
  '/admin/triage',
  '/admin/compliance',
  '/admin/feedback',
  '/admin/learning',
  '/admin/pipeline-trace',
  '/admin/integrations/tallrig',
  '/admin/secrets',
  '/admin/hn-launch',
  '/admin/primitives',
  // Admin PR #3: the Overview's links — a secret by console id, a tab by query.
  '/admin/secrets/AI_API_KEY',
  '/admin/secrets/DATABASE_URL',
  '/admin?tab=scans',
  '/admin?tab=customers',
];

// GET-capable, no-required-query "index" routes for each admin API area.
// Excluded deliberately: POST-only mutation routes (auth, triage,
// hn-launch/draft, seo/submit, triage/pipeline); hn-launch/poll (400s
// without a real HN storyId — not an index route); learning/cron
// (CRON_SECRET-bearer gated, not admin-cookie gated — a different contract).
const API_ROUTES = [
  '/api/admin/audit-log',
  '/api/admin/compliance',
  '/api/admin/feedback',
  '/api/admin/fleet-intelligence',
  '/api/admin/github-profiles',
  '/api/admin/health',
  '/api/admin/keys',
  '/api/admin/learning',
  '/api/admin/learning/refresh',
  '/api/admin/learning/trend',
  '/api/admin/platform-siblings',
  '/api/admin/platforms',
  '/api/admin/repos',
  '/api/admin/stats',
  '/api/admin/integrations/tallrig',
  '/api/admin/metrics/launch',
  '/api/admin/watchdog/briefing',
  '/api/admin/build-status',
  '/api/admin/overview',
];

let port;
let baseUrl;
let serverProc;
let cookie;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port: p } = srv.address();
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function fetchWithTimeout(url, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  return fetch(url, {
    ...opts,
    signal: controller.signal,
    // Every request closes its own socket instead of joining Node's global
    // fetch (undici) keep-alive pool. 28 requests to the same origin left a
    // pooled connection open past the last test, which kept this file's
    // event loop alive well past run-tests.js's per-file timeout even
    // though every assertion had already passed (measured: 28/28 tests
    // green, file still cancelled as "still running"). No dependency needed
    // — plain HTTP/1.1 `Connection: close` is honoured by Next's server.
    headers: { ...opts.headers, Connection: 'close' },
  }).finally(() => clearTimeout(timer));
}

async function waitForServer(url, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetchWithTimeout(url, { method: 'GET' });
      if (res.status < 500) return;
    } catch {
      // not up yet — error-ok, keep polling
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server did not become ready within the deadline: ${url}`);
}

/**
 * Newest mtime under website/app (the sources Next builds `/` from), so an
 * existing build can be told apart from a stale one without a rebuild.
 */
function newestSourceMtime(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(p));
    else newest = Math.max(newest, fs.statSync(p).mtimeMs);
  }
  return newest;
}

/**
 * Build only when no fresh build exists. Node ≤22 applies --test-timeout to
 * the whole file, hooks included, and a cold `next build` on a 2-core CI
 * runner (or here, beside three other heavy files) takes longer than the
 * 120 s heavy cap — so a build inside this hook cancelled all 28 tests
 * before any ran (#725, second cause). CI builds the website once, in its
 * own step, before the heavy suite; locally a build older than any source
 * under website/app is rebuilt, and an up-to-date one is reused and said so.
 */
function ensureWebsiteBuild() {
  const buildId = path.join(WEBSITE, '.next', 'BUILD_ID');
  if (fs.existsSync(buildId) && !process.env.GATETEST_SMOKE_REBUILD) {
    const builtAt = fs.statSync(buildId).mtimeMs;
    if (builtAt >= newestSourceMtime(path.join(WEBSITE, 'app'))) {
      process.stderr.write(`# admin-signed-in-smoke: using the existing website build (BUILD_ID ${fs.readFileSync(buildId, 'utf8').trim()}, built ${new Date(builtAt).toISOString()}); GATETEST_SMOKE_REBUILD=1 forces a rebuild\n`);
      return;
    }
    process.stderr.write('# admin-signed-in-smoke: website/.next is older than website/app — rebuilding\n');
  }
  // Turbopack's build fails in a worktree because of the node_modules
  // junction — --webpack is the documented workaround (issue #691 brief).
  execFileSync('npx', ['next', 'build', '--webpack'], {
    cwd: WEBSITE,
    stdio: 'pipe',
    shell: true,
    timeout: BUILD_TIMEOUT_MS,
    // The build's own stdout (the full route listing) comfortably exceeds
    // execFileSync's 1MB default maxBuffer, which throws "Command failed"
    // with the exit code truncated away — a build that actually succeeded
    // was misreported as a failure this way the first time this test ran.
    maxBuffer: 1024 * 1024 * 64,
  });
}

before(async () => {
  ensureWebsiteBuild();

  port = await findFreePort();
  baseUrl = `http://127.0.0.1:${port}`;

  serverProc = spawn('npx', ['next', 'start', '-p', String(port)], {
    cwd: WEBSITE,
    shell: true,
    // POSIX: own process group, so teardown can kill `sh -c` AND the real
    // `next start` under it in one signal (see `after`). Windows keeps the
    // default: `taskkill /T` walks the tree there.
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      GATETEST_ADMIN_PASSWORD: TEST_PASSWORD,
      NEXT_PUBLIC_BASE_URL: baseUrl,
      PORT: String(port),
    },
    stdio: 'pipe',
  });

  await waitForServer(baseUrl, Date.now() + START_TIMEOUT_MS);

  const loginRes = await fetchWithTimeout(`${baseUrl}/api/admin/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: TEST_PASSWORD }),
  });
  assert.equal(loginRes.status, 200, 'signed-in smoke test could not log in');
  const setCookie = loginRes.headers.get('set-cookie') || '';
  cookie = setCookie.split(';')[0];
  assert.ok(cookie && cookie.includes('='), 'login did not return a session cookie');
});

after(async () => {
  if (!serverProc || serverProc.killed) return;
  // Killing is not enough on its own — a fire-and-forget kill let this test
  // file finish all 28 assertions green and STILL get cancelled by
  // run-tests.js as "still running at the file timeout": the child (and, on
  // Windows, the cmd.exe wrapper `spawn(..., {shell:true})` actually tracks
  // instead of the real `next start` process under it) hadn't exited yet,
  // and Node's `node --test` process doesn't exit until every handle it
  // opened — including the pipes to that child's stdio — has actually
  // closed. So this waits for the real exit instead of just requesting it.
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    serverProc.once('exit', done);
    serverProc.once('close', done);

    if (process.platform === 'win32') {
      // `taskkill /T` kills the whole process tree (the cmd.exe wrapper AND
      // the `next start` process it launched), not just the tracked pid.
      try {
        execFileSync('taskkill', ['/pid', String(serverProc.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch {
        // error-ok — process may have already exited
      }
    } else {
      // `shell: true` means serverProc.pid is `sh -c`, not `next start`.
      // SIGKILL to that pid alone orphans the real server, which keeps its
      // end of our stdio pipes open — and `node --test` cannot exit while a
      // pipe handle is alive. 2026-09-24 (#725): every heavy run on main
      // finished all 28 assertions green and was then cancelled at the
      // 120 s file timeout for exactly this reason. Kill the whole process
      // group (spawned `detached`, so the group id is the pid).
      try {
        process.kill(-serverProc.pid, 'SIGKILL');
      } catch {
        serverProc.kill('SIGKILL'); // error-ok — group gone; kill the leader
      }
    }

    // Belt: if neither event fires (a defunct/already-reaped child on some
    // platform), don't hang the suite forever waiting for it.
    setTimeout(done, 5000).unref();
  });

  // Braces: whatever survived the kill, nothing it holds may keep THIS
  // process alive. Closing our ends of the pipes is what lets the runner
  // read the summary line and end the file.
  for (const stream of [serverProc.stdin, serverProc.stdout, serverProc.stderr]) {
    if (stream && !stream.destroyed) stream.destroy();
  }
});

function authedHeaders() {
  return { Cookie: cookie };
}

describe('admin pages render when signed in', () => {
  for (const p of PAGES) {
    it(`GET ${p} → 200, no server error`, async () => {
      const res = await fetchWithTimeout(`${baseUrl}${p}`, { headers: authedHeaders() });
      assert.equal(res.status, 200, `${p} returned ${res.status}`);
      const body = await res.text();
      assert.ok(
        !/Application error: a (server-side|client-side) exception has occurred/i.test(body),
        `${p} rendered a Next.js error boundary`,
      );
    });
  }
});

describe('admin Overview (PR #3) answers in three states, never a blank', () => {
  it('GET /api/admin/overview → 200, every panel in ok / failed / cannot-tell, a server request id', async () => {
    const res = await fetchWithTimeout(`${baseUrl}/api/admin/overview`, { headers: authedHeaders() });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('x-request-id') || '', /^ov_/);
    const body = await res.json();
    const keys = ['readiness', 'queue', 'worker', 'deliveries', 'scans', 'integrations', 'secrets'];
    for (const k of keys) assert.ok(['ok', 'failed', 'cannot-tell'].includes(body.panels[k] && body.panels[k].state), `${k}: ${JSON.stringify(body.panels[k])}`);
    assert.ok(Array.isArray(body.actions));
    assert.doesNotMatch(JSON.stringify(body), /ANTHROPIC/, 'console ids only');
  });

  it('GET /admin/secrets/<not a variable name> → 404, not the panel', async () => {
    const res = await fetchWithTimeout(`${baseUrl}/admin/secrets/not-a-name`, { headers: authedHeaders() });
    assert.equal(res.status, 404);
  });
});

describe('admin API index routes respond when signed in', () => {
  for (const route of API_ROUTES) {
    it(`GET ${route} → 200 or a documented 503, never a server error`, async () => {
      const res = await fetchWithTimeout(`${baseUrl}${route}`, { headers: authedHeaders() });
      if (res.status !== 200 && res.status !== 503) {
        const body = await res.text().catch(() => '');
        assert.fail(`${route} returned ${res.status}: ${body.slice(0, 300)}`);
      }
    });
  }
});

// Admin PR #6 — "Health and deploy truth" (docs/admin-audit/05-synthesis.md
// proof 6). Status codes are not enough here: the page keys its rows on the
// roster in health-composite.js, so the LIVE route must answer exactly that
// roster, and the build status must carry the readiness relation the page
// and the top bar print. A route that drifts from the roster leaves a row
// reading "Not checked" forever (the "github" vs "gluecron" defect).
describe('health and deploy truth: the live routes answer what the page reads', () => {
  const { SELF_TEST_CHECKS } = require(path.join(WEBSITE, 'app', 'lib', 'health-composite.js'));

  it('GET /api/admin/health answers every roster id exactly once, and Ready agrees with missingRequired', async () => {
    const res = await fetchWithTimeout(`${baseUrl}/api/admin/health`, { headers: authedHeaders() });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.checks.map((c) => c.id), SELF_TEST_CHECKS.map((c) => c.id));
    for (const c of body.checks) assert.ok(['ok', 'warn', 'fail'].includes(c.status), `${c.id}: ${c.status}`);
    assert.equal(body.ready, body.missingRequired.length === 0);
  });

  it('GET /api/admin/build-status carries the readiness relation with a known mark', async () => {
    const res = await fetchWithTimeout(`${baseUrl}/api/admin/build-status`, { headers: authedHeaders() });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(['pass', 'high', 'notrun'].includes(body.relation && body.relation.mark), JSON.stringify(body.relation));
    // Stale is deployed ≠ main: an uncompared build is null (cannot tell), never false.
    if (!body.main.checked) assert.equal(body.buildStale, null);
  });
});
