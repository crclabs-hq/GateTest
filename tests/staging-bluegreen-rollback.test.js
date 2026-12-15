'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { auditSystemdUnitHardening } = require('../src/core/systemd-unit-hardening');

const REPO_ROOT = path.resolve(__dirname, '..');
const CADDY_STAGING = path.join(REPO_ROOT, 'infra/staging/Caddyfile.staging');
const SYSTEMD_SLOT_UNIT = path.join(REPO_ROOT, 'infra/staging/gatetest-web@.service');
const SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts/deploy/staging-smoke-gate.mjs');
const BLUE_GREEN_SH = path.join(REPO_ROOT, 'scripts/deploy/blue-green-slot.sh');
const ROLLBACK_SH = path.join(REPO_ROOT, 'scripts/deploy/gatetest-rollback.sh');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startMockStagingServer(t, overrides = {}) {
  const cfg = {
    commit: 'abc1234deadbeef',
    ok: true,
    ready: true,
    healthy: true,
    noindex: true,
    expectedAuth: null,
    githubAppLink: true,
    routeOverrides: {},
    ...overrides,
  };

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (cfg.expectedAuth) {
        const expected = `Basic ${Buffer.from(cfg.expectedAuth, 'utf8').toString('base64')}`;
        if (req.headers.authorization !== expected) {
          res.writeHead(401, { 'www-authenticate': 'Basic realm="staging"' });
          res.end('Unauthorized');
          return;
        }
      }

      const headers = {};
      if (cfg.noindex) headers['x-robots-tag'] = 'noindex, nofollow, noarchive';

      if (req.url === '/api/status') {
        res.writeHead(200, { ...headers, 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: cfg.ok,
          ready: cfg.ready,
          healthy: cfg.healthy,
          commit: cfg.commit,
        }));
        return;
      }

      if (Object.prototype.hasOwnProperty.call(cfg.routeOverrides, req.url)) {
        const ov = cfg.routeOverrides[req.url];
        res.writeHead(ov.status || 200, { ...headers, 'content-type': 'text/html; charset=utf-8', ...(ov.headers || {}) });
        res.end(ov.body ?? '<html><head><title>Override</title></head><body>ok</body></html>');
        return;
      }

      const bodyExtra = req.url === '/github/setup' && cfg.githubAppLink
        ? '<a href="https://github.com/apps/gatetest-app">Install GateTest</a>'
        : '<p>GateTest staging page</p>';
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>GateTest ${req.url}</title></head><body>${bodyExtra}</body></html>`);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      t.after(() => new Promise((done) => server.close(() => done())));
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function getClosedLocalUrl() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(`http://127.0.0.1:${port}`));
    });
  });
}

function runBash(scriptPath, args) {
  return spawnSync('bash', [scriptPath, ...args], { encoding: 'utf8', timeout: 15000 });
}

describe('staging-smoke-gate.mjs — control pairs against real local node:http server', () => {
  it('PASSES (exit 0) on healthy 200 + noindex + matching commit + gatetest-app + Basic Auth', async (t) => {
    const { runStagingSmokeGate, runCli } = await import(SMOKE_SCRIPT);
    const { url } = await startMockStagingServer(t, { expectedAuth: 'stageuser:stagepass' });

    const res = await runStagingSmokeGate({
      url,
      commit: 'abc1234',
      basicAuthEnv: 'STAGING_TEST_AUTH',
      requireNoindex: true,
      env: { STAGING_TEST_AUTH: 'stageuser:stagepass' },
    });
    assert.equal(res.status, 'PASSED', JSON.stringify(res));
    assert.equal(res.exitCode, 0);
    assert.equal(res.failures.length, 0);
    assert.equal(res.notCheckedReasons.length, 0);
    assert.equal(res.statusCheck.ready, true);
    assert.equal(res.routes.length, 13);

    const cli = await runCli(
      ['--url', url, '--commit', 'abc1234', '--basic-auth-env', 'STAGING_TEST_AUTH', '--require-noindex=1', '--json'],
      { STAGING_TEST_AUTH: 'stageuser:stagepass' },
    );
    assert.equal(cli.exitCode, 0);
    assert.equal(JSON.parse(cli.stdout).status, 'PASSED');
  });

  it('BLOCKS (exit 1) when X-Robots-Tag noindex is missing with --require-noindex=1', async (t) => {
    const { runStagingSmokeGate } = await import(SMOKE_SCRIPT);
    const { url } = await startMockStagingServer(t, { noindex: false });

    const res = await runStagingSmokeGate({ url, requireNoindex: true });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.exitCode, 1);
    assert.ok(res.failures.some((f) => f.includes('noindex')), JSON.stringify(res.failures));
  });

  it('BLOCKS (exit 1) when /api/status reports ready: false or commit mismatch', async (t) => {
    const { runStagingSmokeGate } = await import(SMOKE_SCRIPT);
    const notReady = await startMockStagingServer(t, { ready: false });
    const res1 = await runStagingSmokeGate({ url: notReady.url });
    assert.equal(res1.status, 'BLOCKED');
    assert.equal(res1.exitCode, 1);
    assert.ok(res1.failures.some((f) => f.includes('ready=false')));

    const wrongCommit = await startMockStagingServer(t, { commit: '9999999abcdef' });
    const res2 = await runStagingSmokeGate({ url: wrongCommit.url, commit: 'abc1234' });
    assert.equal(res2.status, 'BLOCKED');
    assert.equal(res2.exitCode, 1);
    assert.ok(res2.failures.some((f) => f.includes('does not start with expected')));
  });

  it('BLOCKS (exit 1) on HTTP 500 on /checkout or missing gatetest-app URL on /github/setup', async (t) => {
    const { runStagingSmokeGate } = await import(SMOKE_SCRIPT);
    const checkout500 = await startMockStagingServer(t, {
      routeOverrides: { '/checkout': { status: 500, body: '<html><head><title>Err</title></head></html>' } },
    });
    const res1 = await runStagingSmokeGate({ url: checkout500.url });
    assert.equal(res1.status, 'BLOCKED');
    assert.equal(res1.exitCode, 1);
    assert.ok(res1.failures.some((f) => f.includes('/checkout') && f.includes('500')));

    const missingApp = await startMockStagingServer(t, { githubAppLink: false });
    const res2 = await runStagingSmokeGate({ url: missingApp.url });
    assert.equal(res2.status, 'BLOCKED');
    assert.equal(res2.exitCode, 1);
    assert.ok(res2.failures.some((f) => f.includes('/github/setup') && f.includes('gatetest-app')));
  });

  it('returns NOT CHECKED (exit 2) on unreachable port and on unset basic-auth env var', async () => {
    const { runStagingSmokeGate } = await import(SMOKE_SCRIPT);
    const closedUrl = await getClosedLocalUrl();
    const res = await runStagingSmokeGate({ url: closedUrl, timeoutMs: 1000 });
    assert.equal(res.status, 'NOT CHECKED');
    assert.equal(res.exitCode, 2);
    assert.ok(res.notCheckedReasons.length > 0);

    const missingAuth = await runStagingSmokeGate({
      url: closedUrl,
      basicAuthEnv: 'UNSET_STAGING_CRED',
      env: {},
    });
    assert.equal(missingAuth.status, 'NOT CHECKED');
    assert.equal(missingAuth.exitCode, 2);
    assert.ok(missingAuth.notCheckedReasons[0].includes('UNSET_STAGING_CRED'));
  });
});

describe('blue-green-slot.sh & gatetest-rollback.sh — real isolated filesystem execution', () => {
  it('performs initial deploy (3001), second deploy swap (3002 + previous), fail-closed rejected 3rd deploy, and atomic rollback back to 3001', (t) => {
    const root = makeTempDir(t, 'gt-bluegreen-');
    for (const sha of ['rel-001', 'rel-002', 'rel-003']) {
      fs.mkdirSync(path.join(root, 'releases', sha), { recursive: true });
    }

    // 1. Initial deploy -> port 3001
    const d1 = runBash(BLUE_GREEN_SH, [
      '--root', root,
      '--sha', 'rel-001',
      '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3001" && test "$GATETEST_RELEASE_SHA" = "rel-001"',
    ]);
    assert.equal(d1.status, 0, d1.stdout + d1.stderr);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3001');
    assert.equal(fs.existsSync(path.join(root, 'releases', 'previous')), false);

    // Rollback before a previous release exists must fail closed cleanly.
    const noPrev = runBash(ROLLBACK_SH, ['--root', root]);
    assert.equal(noPrev.status, 1, 'rollback without previous release must exit 1');
    assert.match(noPrev.stderr, /No previous release/);

    // 2. Second deploy -> swaps to port 3002 and records previous=rel-001
    const d2 = runBash(BLUE_GREEN_SH, [
      '--root', root,
      '--sha', 'rel-002',
      '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3002" && test "$GATETEST_RELEASE_SHA" = "rel-002"',
    ]);
    assert.equal(d2.status, 0, d2.stdout + d2.stderr);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'previous')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3002');

    // 3. Failing health-cmd on 3rd deploy leaves live current/previous/port untouched (fail-closed!)
    const d3Fail = runBash(BLUE_GREEN_SH, [
      '--root', root,
      '--sha', 'rel-003',
      '--health-cmd', 'exit 1',
    ]);
    assert.equal(d3Fail.status, 1, 'failing health check must block cutover');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'previous')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3002');

    // 4. Failing cutover-cmd restores prior slot state cleanly
    const d3CutoverFail = runBash(BLUE_GREEN_SH, [
      '--root', root,
      '--sha', 'rel-003',
      '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3001"',
      '--cutover-cmd', 'exit 1',
    ]);
    assert.equal(d3CutoverFail.status, 1);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'previous')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3002');

    // 5. Atomic rollback swaps back to rel-001 on port 3001 in <5s
    const startMs = Date.now();
    const rb = runBash(ROLLBACK_SH, [
      '--root', root,
      '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3001" && test "$GATETEST_RELEASE_SHA" = "rel-001"',
    ]);
    const elapsedMs = Date.now() - startMs;
    assert.equal(rb.status, 0, rb.stdout + rb.stderr);
    assert.ok(elapsedMs < 5000, `rollback took ${elapsedMs}ms (expected <5000ms)`);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-001');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'previous')), 'rel-002');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3001');
  });

  it('prunes old releases beyond the last 5 verified slots', (t) => {
    const root = makeTempDir(t, 'gt-prune-');
    const shas = ['rel-1', 'rel-2', 'rel-3', 'rel-4', 'rel-5', 'rel-6', 'rel-7'];
    for (const sha of shas) {
      fs.mkdirSync(path.join(root, 'releases', sha), { recursive: true });
      const res = runBash(BLUE_GREEN_SH, [
        '--root', root,
        '--sha', sha,
        '--health-cmd', 'test -d "$GATETEST_RELEASE_DIR"',
      ]);
      assert.equal(res.status, 0, `${sha}: ${res.stdout}${res.stderr}`);
    }
    const remaining = fs.readdirSync(path.join(root, 'releases'))
      .filter((name) => !['current', 'previous'].includes(name))
      .sort();
    assert.deepEqual(remaining, ['rel-3', 'rel-4', 'rel-5', 'rel-6', 'rel-7']);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-7');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'previous')), 'rel-6');
  });
});

describe('infra/staging hardening directives — Caddyfile.staging & gatetest-web@.service', () => {
  it('verifies Caddyfile.staging enforces TLS 1.2/1.3, admin off, noindex, env-gated Basic Auth, 26MB cap, and zero hardcoded hashes', () => {
    const caddy = fs.readFileSync(CADDY_STAGING, 'utf8');
    assert.match(caddy, /\{\$STAGING_HOST\}/);
    assert.match(caddy, /\badmin\s+off\b/);
    assert.match(caddy, /protocols\s+tls1\.2\s+tls1\.3/);
    assert.match(caddy, /X-Robots-Tag\s+"noindex,\s*nofollow,\s*noarchive"/);
    assert.match(caddy, /\{\$STAGING_AUTH_USER\}\s+\{\$STAGING_AUTH_BCRYPT\}/);
    assert.match(caddy, /-Server/);
    assert.match(caddy, /-X-Powered-By/);
    assert.match(caddy, /-Via/);
    assert.match(caddy, /max_size\s+26MB/);
    assert.match(caddy, /reverse_proxy\s+127\.0\.0\.1:\{\$STAGING_ACTIVE_PORT:3001\}/);
    assert.match(caddy, /lb_try_duration\s+20s/);
    assert.doesNotMatch(caddy, /\$2[aby]\$\d{2}\$/);
  });

  it('verifies gatetest-web@.service passes auditSystemdUnitHardening with strict ADR-009 sandbox and zero inline secrets', () => {
    const unitText = fs.readFileSync(SYSTEMD_SLOT_UNIT, 'utf8');
    const audit = auditSystemdUnitHardening('gatetest-web@.service', unitText, { requireStrictProtectSystem: true });
    assert.equal(audit.status, 'PASSED', JSON.stringify(audit.violations));
    assert.equal(audit.user, 'gatetest');
    assert.deepEqual(audit.violations, []);
    assert.match(unitText, /WorkingDirectory=\/opt\/gatetest\/releases\/current\/website/);
    assert.match(unitText, /Group=gatetest/);
    assert.match(unitText, /Environment=PORT=%i/);
    assert.match(unitText, /MemoryMax=2G/);
    assert.match(unitText, /NoNewPrivileges=yes/);
    assert.match(unitText, /ProtectSystem=strict/);
    assert.match(unitText, /ProtectHome=yes/);
    assert.match(unitText, /PrivateTmp=yes/);
    assert.match(unitText, /CapabilityBoundingSet=\s*$/m);
    assert.match(unitText, /Restart=on-failure/);
  });
});
