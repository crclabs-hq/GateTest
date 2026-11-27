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
 * The site runs against a REAL PostgreSQL. Since GT-3.4 a sign-in records a
 * row in admin_sessions and refuses (503) when no database is reachable, so a
 * signed-in smoke test needs one. The site's driver is Neon's HTTP client, not
 * the wire protocol, so tests/helpers/neon-http-shim.js serves the Neon SQL
 * endpoint over a throwaway local PostgreSQL (tests/helpers/pg-local.js) and
 * tests/helpers/neon-fetch-preload.cjs (a `node --require` preload on the
 * spawned server) sends the driver's requests to it: production code is not
 * touched. The site's own migration runner applies website/migrations/*.sql.
 *
 * API routes are asserted 200, except the ones in DOCUMENTED_503 below, which
 * cannot answer 200 here for a reason named per route (a third-party credential
 * or a backing service that does not exist in a test). A route there must still
 * answer its documented 503, and a genuine 500 anywhere fails the test.
 *
 * Without PostgreSQL binaries the file reports ONE "not checked" skip (as the
 * other pg tests do); GATETEST_REQUIRE_PG=1 (the nightly heavy run) fails it.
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
const { startLocalPg } = require('../helpers/pg-local');
const { startDbFixture, driverMode } = require('../helpers/db-driver-mode');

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

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# admin-signed-in-smoke: ${skip}\n`);

// Unavailable: ONE skipped test (or a failure when the nightly run requires PG),
// the same shape as tests/heavy/admin-session-store-pg.test.js.
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

let port;
let baseUrl;
let serverProc;
let cookie;
let fixture;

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

/**
 * Apply website/migrations/*.sql the way production does: the site's own
 * runner (app/lib/control/migrate.ts), through the site's own client factory
 * (the Neon driver over the shim, or the `pg` Pool: GT_DB_DRIVER), so the
 * transactions and the ledger go over the driver under test too.
 */
async function migrateThroughDriver(fx) {
  const { loadControl } = require('../control-harness');
  const { ensureMigrated } = loadControl('app/lib/control/migrate.ts');
  const result = await ensureMigrated(fx.sql(), { dir: path.join(WEBSITE, 'migrations') });
  assert.equal(result.state, 'ok', `migrations did not apply: ${result.reason}`);
  assert.ok(result.applied.length > 0, 'no migration was applied to the fresh database');
  // The store schema (ADR-003): converted stores no longer create their tables, so the database is
  // built by the numbered runner the deploy runs (db:migrate), over the same driver under test.
  const { runMigrations } = require('../../website/app/lib/migrate/runner');
  const { fromSql } = require('../../website/app/lib/migrate/adapter');
  const schema = await runMigrations(fromSql(fx.sql()), path.join(WEBSITE, 'migrations', 'schema'));
  assert.notEqual(schema.status, 'not_checked', `schema migrations did not apply: ${JSON.stringify(schema.notChecked)}`);
}

suite('admin signed-in smoke against a real PostgreSQL', () => {
  before(async () => {
    ensureWebsiteBuild();

    fixture = await startDbFixture(pg, driverMode());
    await migrateThroughDriver(fixture);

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
        // Neon mode: the site's HTTP traffic goes to the shim over the real
        // PostgreSQL. pg mode: the site's Pool connects to it directly.
        DATABASE_URL: fixture.url,
        ...fixture.env,
        NEXT_PUBLIC_BASE_URL: baseUrl,
        PORT: String(port),
        // `next start` is a production server, and a production box never sets
        // this (website/app/admin/primitives/visible.js), so the fixture page's
        // gate is asserted as production sees it whatever the runner exports.
        GATETEST_E2E_FAKE_UPSTREAMS: '',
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
    // The base schema, the way an operator creates it on a fresh database
    // (POST /api/db/init, idempotent, admin-only; the control-plane migrations
    // were applied above through the site's own runner).
    const initRes = await fetchWithTimeout(`${baseUrl}/api/db/init`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl },
    });
    assert.equal(initRes.status, 200, `POST /api/db/init returned ${initRes.status}: ${(await initRes.text()).slice(0, 300)}`);
    // Positive control: the site really reached the database through the
    // driver under test (a server that never used it would make every 200
    // below mean nothing): shim requests in neon mode, the site's own pooled
    // connections in pg mode.
    assert.ok(await fixture.proof() > 0, `the site made no database request through the ${fixture.mode} driver`);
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

  after(async () => {
    if (fixture) await fixture.stop();
    pg.stop();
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

  // 5f9caca7d: the primitives fixture page (a deliberately failed read) is a
  // 404 on a production server, signed in or not. Development and the e2e run
  // still serve it (tests/admin-walk-2026-11-21.test.js, website/e2e).
  describe('fixture pages stay off a production server', () => {
    it('GET /admin/primitives signed in → 404, not the fixtures', async () => {
      const res = await fetchWithTimeout(`${baseUrl}/admin/primitives`, { headers: authedHeaders() });
      assert.equal(res.status, 404, `/admin/primitives returned ${res.status}`);
      const body = await res.text();
      assert.ok(
        !/Application error: a (server-side|client-side) exception has occurred/i.test(body),
        '/admin/primitives rendered a Next.js error boundary',
      );
    });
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

  // Routes that cannot answer 200 against this database, and why. Each must
  // still answer exactly this status; anything else (a 500 above all) fails.
  const DOCUMENTED = {
    '/api/admin/repos': {
      status: 503,
      why: 'needs a GitHub token, a third-party credential a test does not hold',
      body: /No GitHub token configured/,
    },
  };

  describe('admin API index routes respond 200 against a real database', () => {
    for (const route of API_ROUTES) {
      const documented = DOCUMENTED[route];
      it(`GET ${route} -> ${documented ? documented.status : 200}${documented ? ` (${documented.why})` : ''}`, async () => {
        const res = await fetchWithTimeout(`${baseUrl}${route}`, { headers: authedHeaders() });
        const want = documented ? documented.status : 200;
        if (res.status !== want) {
          const body = await res.text().catch(() => '');
          assert.fail(`${route} returned ${res.status}, expected ${want}: ${body.slice(0, 300)}`);
        }
        if (documented) assert.match(await res.text(), documented.body, `${route} answered ${want} for a different reason`);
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
});
