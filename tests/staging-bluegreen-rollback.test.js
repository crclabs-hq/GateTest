'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { auditSystemdUnitHardening } = require('../src/core/systemd-unit-hardening');
const RollbackHonestyModule = require('../src/modules/rollback-honesty');

const REPO_ROOT = path.resolve(__dirname, '..');
const CADDY_STAGING = path.join(REPO_ROOT, 'infra/staging/Caddyfile.staging');
const SYSTEMD_SLOT_UNIT = path.join(REPO_ROOT, 'infra/staging/gatetest-staging-web@.service');
const SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts/deploy/staging-smoke-gate.mjs');
const BLUE_GREEN_SH = path.join(REPO_ROOT, 'scripts/deploy/blue-green-slot.sh');
const ROLLBACK_SH = path.join(REPO_ROOT, 'scripts/deploy/gatetest-rollback.sh');
const RUNBOOK_MD = path.join(REPO_ROOT, 'docs/deploy/STAGING-SAZVO-AND-ROLLBACK.md');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function startMockStagingServer(t, overrides = {}) {
  const cfg = {
    commit: 'abc1234deadbeef', ok: true, ready: true, healthy: true,
    noindex: true, expectedAuth: null, githubAppLink: true, routeOverrides: {},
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
      const headers = cfg.noindex ? { 'x-robots-tag': 'noindex, nofollow, noarchive' } : {};
      if (req.url === '/api/status') {
        res.writeHead(200, { ...headers, 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: cfg.ok, ready: cfg.ready, healthy: cfg.healthy, commit: cfg.commit }));
        return;
      }
      if (Object.prototype.hasOwnProperty.call(cfg.routeOverrides, req.url)) {
        const ov = cfg.routeOverrides[req.url];
        if (typeof ov.handler === 'function') { ov.handler(req, res, headers); return; }
        res.writeHead(ov.status || 200, { ...headers, 'content-type': 'text/html; charset=utf-8', ...(ov.headers || {}) });
        res.end(ov.body ?? '<html><head><title>Override</title></head><body>ok</body></html>');
        return;
      }
      const extra = req.url === '/github/setup' && cfg.githubAppLink
        ? '<a href="https://github.com/apps/gatetest-app">Install GateTest</a>'
        : '<p>GateTest staging page</p>';
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>GateTest ${req.url}</title></head><body>${extra}</body></html>`);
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

const runBash = (scriptPath, args) => spawnSync('bash', [scriptPath, ...args], { encoding: 'utf8', timeout: 15000 });

describe('staging-smoke-gate.mjs — control pairs & hardening against real node:http', () => {
  it('PASSES (exit 0) on healthy 200 + noindex + matching commit + gatetest-app + Basic Auth', async (t) => {
    const { runStagingSmokeGate, runCli } = await import(SMOKE_SCRIPT);
    const { url } = await startMockStagingServer(t, { expectedAuth: 'stageuser:stagepass' });
    const res = await runStagingSmokeGate({
      url, commit: 'abc1234', basicAuthEnv: 'STAGING_TEST_AUTH', requireNoindex: true,
      env: { STAGING_TEST_AUTH: 'stageuser:stagepass' },
    });
    assert.equal(res.status, 'PASSED', JSON.stringify(res));
    assert.equal(res.exitCode, 0);
    assert.equal(res.routes.length, 13);

    const cli = await runCli(
      ['--url', url, '--commit', 'abc1234', '--basic-auth-env', 'STAGING_TEST_AUTH', '--require-noindex=1', '--json'],
      { STAGING_TEST_AUTH: 'stageuser:stagepass' },
    );
    assert.equal(cli.exitCode, 0);
    assert.equal(JSON.parse(cli.stdout).status, 'PASSED');

    // Deploy-path invariant: honest monitor-level healthy=false must NOT block a ready slot.
    const degradedMonitor = await startMockStagingServer(t, { ok: true, ready: true, healthy: false });
    const rDegraded = await runStagingSmokeGate({ url: degradedMonitor.url, commit: 'abc1234', requireNoindex: true });
    assert.equal(rDegraded.status, 'PASSED', JSON.stringify(rDegraded));
    assert.equal(rDegraded.exitCode, 0);
  });

  it('BLOCKS (exit 1) when noindex is missing, ready is false, commit mismatches, /checkout 500s, or gatetest-app is absent', async (t) => {
    const { runStagingSmokeGate } = await import(SMOKE_SCRIPT);
    const noNoindex = await startMockStagingServer(t, { noindex: false });
    const r1 = await runStagingSmokeGate({ url: noNoindex.url, requireNoindex: true });
    assert.equal(r1.status, 'BLOCKED'); assert.equal(r1.exitCode, 1);
    assert.ok(r1.failures.some((f) => f.includes('noindex')));

    const notReady = await startMockStagingServer(t, { ready: false, commit: '9999999' });
    const r2 = await runStagingSmokeGate({ url: notReady.url, commit: 'abc1234' });
    assert.equal(r2.status, 'BLOCKED'); assert.equal(r2.exitCode, 1);
    assert.ok(r2.failures.some((f) => f.includes('ready=false')));
    assert.ok(r2.failures.some((f) => f.includes('does not start with expected')));

    const badCheckout = await startMockStagingServer(t, {
      githubAppLink: false,
      routeOverrides: { '/checkout': { status: 500, body: '<html><head><title>Err</title></head></html>' } },
    });
    const r3 = await runStagingSmokeGate({ url: badCheckout.url });
    assert.equal(r3.status, 'BLOCKED'); assert.equal(r3.exitCode, 1);
    assert.ok(r3.failures.some((f) => f.includes('/checkout') && f.includes('500')));
    assert.ok(r3.failures.some((f) => f.includes('/github/setup') && f.includes('gatetest-app')));
  });

  it('returns NOT CHECKED (exit 2) on unreachable port, unset auth env, and slow-trickling deadline breach; refuses cross-origin route', async (t) => {
    const { runStagingSmokeGate } = await import(SMOKE_SCRIPT);
    const closedUrl = await getClosedLocalUrl();
    const rClosed = await runStagingSmokeGate({ url: closedUrl, timeoutMs: 500 });
    assert.equal(rClosed.status, 'NOT CHECKED'); assert.equal(rClosed.exitCode, 2);

    const rNoAuth = await runStagingSmokeGate({ url: closedUrl, basicAuthEnv: 'UNSET_STAGING_CRED', env: {} });
    assert.equal(rNoAuth.status, 'NOT CHECKED'); assert.equal(rNoAuth.exitCode, 2);

    // Hardening: slow-trickling response must hit overall wall-clock deadline and return NOT CHECKED.
    const trickleTimers = [];
    t.after(() => { for (const id of trickleTimers) clearInterval(id); });
    const slowSrv = await startMockStagingServer(t, {
      routeOverrides: {
        '/': {
          handler(_req, res, headers) {
            res.writeHead(200, { ...headers, 'content-type': 'text/html' });
            res.write('<html><head><title>Slow');
            const id = setInterval(() => { if (!res.destroyed) res.write(' '); }, 50);
            trickleTimers.push(id);
            res.on('close', () => clearInterval(id));
          },
        },
      },
    });
    const rSlow = await runStagingSmokeGate({ url: slowSrv.url, routes: ['/'], timeoutMs: 250 });
    assert.equal(rSlow.status, 'NOT CHECKED', JSON.stringify(rSlow));
    assert.equal(rSlow.exitCode, 2);

    // Hardening: cross-origin route in options.routes must be refused without sending credentials.
    let crossOriginHit = false;
    const rogueSrv = await startMockStagingServer(t, {
      routeOverrides: { '/steal': { handler(_req, res) { crossOriginHit = true; res.writeHead(200); res.end('ok'); } } },
    });
    const goodSrv = await startMockStagingServer(t, { expectedAuth: 'u:p' });
    const rCross = await runStagingSmokeGate({
      url: goodSrv.url, basicAuthEnv: 'AUTH_ENV', env: { AUTH_ENV: 'u:p' },
      routes: [`${rogueSrv.url}/steal`],
    });
    assert.equal(rCross.status, 'BLOCKED'); assert.equal(rCross.exitCode, 1);
    assert.equal(crossOriginHit, false, 'cross-origin route must never receive a request or Basic Auth header');
    assert.ok(rCross.failures.some((f) => f.includes('cross-origin')));
  });
});

describe('blue-green-slot.sh & gatetest-rollback.sh — dual-slot symlinks, rollback & hostile inputs', () => {
  it('updates per-slot symlinks before health-cmd, restores on health/cutover failure, and rolls back atomically in <5s', (t) => {
    const root = makeTempDir(t, 'gt-bluegreen-');
    for (const sha of ['rel-001', 'rel-002', 'rel-003']) fs.mkdirSync(path.join(root, 'releases', sha), { recursive: true });

    // 1. Initial deploy -> slot-3001 points to rel-001 BEFORE health-cmd runs
    const d1 = runBash(BLUE_GREEN_SH, [
      '--root', root, '--sha', 'rel-001',
      '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3001" && test "$(readlink -- "$GATETEST_SLOT_LINK")" = "rel-001"',
    ]);
    assert.equal(d1.status, 0, d1.stdout + d1.stderr);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-001');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'slot-3001')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3001');
    assert.equal(runBash(ROLLBACK_SH, ['--root', root]).status, 1);

    // 2. Second deploy -> slot-3002 -> rel-002 while slot-3001 still points to rel-001
    const d2 = runBash(BLUE_GREEN_SH, [
      '--root', root, '--sha', 'rel-002',
      '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3002" && test "$(readlink -- "$GATETEST_SLOT_LINK")" = "rel-002"',
    ]);
    assert.equal(d2.status, 0, d2.stdout + d2.stderr);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'previous')), 'rel-001');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'slot-3002')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'slot-3001')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3002');

    // 3. Failing health-cmd on 3rd deploy restores slot-3001 back to rel-001 and leaves current untouched
    const d3Fail = runBash(BLUE_GREEN_SH, ['--root', root, '--sha', 'rel-003', '--health-cmd', 'exit 1']);
    assert.equal(d3Fail.status, 1);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'slot-3001')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3002');

    // 4. Failing cutover-cmd restores current, previous, active-port, AND slot-3001
    const d3Cut = runBash(BLUE_GREEN_SH, [
      '--root', root, '--sha', 'rel-003', '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3001"', '--cutover-cmd', 'exit 1',
    ]);
    assert.equal(d3Cut.status, 1);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'slot-3001')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3002');

    // 5. Rollback health failure leaves live slot untouched; valid rollback flips to rel-001 on 3001 in <5s
    assert.equal(runBash(ROLLBACK_SH, ['--root', root, '--health-cmd', 'exit 1']).status, 1);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-002');
    const startMs = Date.now();
    const rb = runBash(ROLLBACK_SH, [
      '--root', root,
      '--health-cmd', 'test "$GATETEST_TARGET_PORT" = "3001" && test "$(readlink -- "$GATETEST_SLOT_LINK")" = "rel-001"',
    ]);
    assert.equal(rb.status, 0, rb.stdout + rb.stderr);
    assert.ok(Date.now() - startMs < 5000);
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'current')), 'rel-001');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'previous')), 'rel-002');
    assert.equal(fs.readlinkSync(path.join(root, 'releases', 'slot-3001')), 'rel-001');
    assert.equal(fs.readFileSync(path.join(root, 'state', 'active-port'), 'utf8').trim(), '3001');
  });

  it('rejects hostile --sha inputs and never deletes outside releases on poisoned release-history', (t) => {
    const parent = makeTempDir(t, 'gt-hostile-');
    const root = path.join(parent, 'app');
    const sibling = path.join(parent, 'precious-sibling');
    fs.mkdirSync(path.join(root, 'releases', 'rel-1'), { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'safe');

    for (const badSha of ['../escape', 'a/b', '-rf', '.hidden', 'current', 'slot-3001']) {
      const res = runBash(BLUE_GREEN_SH, ['--root', root, '--sha', badSha, '--health-cmd', 'true']);
      assert.equal(res.status, 1, `expected bad sha "${badSha}" to be rejected`);
    }

    // Seed poisoned state/release-history with traversal & invalid entries before deploying 6 real releases
    fs.mkdirSync(path.join(root, 'state'), { recursive: true });
    fs.writeFileSync(path.join(root, 'state', 'release-history'), '..\n../precious-sibling\n-rf\nslot-3001\n');
    for (const sha of ['rel-1', 'rel-2', 'rel-3', 'rel-4', 'rel-5', 'rel-6', 'rel-7']) {
      fs.mkdirSync(path.join(root, 'releases', sha), { recursive: true });
      const res = runBash(BLUE_GREEN_SH, ['--root', root, '--sha', sha, '--health-cmd', 'test -d "$GATETEST_RELEASE_DIR"']);
      assert.equal(res.status, 0, `${sha}: ${res.stdout}${res.stderr}`);
    }
    assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'safe');
    assert.equal(fs.existsSync(root), true);
    const remaining = fs.readdirSync(path.join(root, 'releases'))
      .filter((n) => !['current', 'previous', 'slot-3001', 'slot-3002'].includes(n)).sort();
    assert.deepEqual(remaining, ['rel-3', 'rel-4', 'rel-5', 'rel-6', 'rel-7']);
  });

  it('passes rollbackHonesty on gatetest-rollback.sh with 0 errors and still flags a print-only fake rollback script', async (t) => {
    const scanScript = async (relPath, content) => {
      const dir = makeTempDir(t, 'gt-rb-honesty-');
      const fullPath = path.join(dir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      const checks = [];
      const result = { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } };
      await new RollbackHonestyModule().run(result, { projectRoot: dir });
      return checks;
    };

    const realChecks = await scanScript('scripts/deploy/gatetest-rollback.sh', fs.readFileSync(ROLLBACK_SH, 'utf8'));
    const realErrors = realChecks.filter((c) => !c.passed && c.severity === 'error');
    const realLies = realChecks.filter((c) => !c.passed && c.name.startsWith('rollback:announces-without-action'));
    const realPerformed = realChecks.filter((c) => c.passed && c.name.startsWith('rollback:performed'));
    assert.equal(realErrors.length, 0, JSON.stringify(realErrors));
    assert.equal(realLies.length, 0, JSON.stringify(realLies));
    assert.equal(realChecks.some((c) => c.notChecked === true), false);
    assert.ok(realPerformed.length >= 1, `expected rollback:performed check, got ${JSON.stringify(realChecks)}`);

    // Negative control: a print-only script announcing completion without state change must still error.
    const fakeScript = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'log() { printf \'[rollback] %s\\n\' "$*"; }',
      'log "rollback complete: current=rel-001 port=3001 slot=slot-3001 previous=rel-002"',
      '',
    ].join('\n');
    const fakeChecks = await scanScript('scripts/deploy/fake-rollback.sh', fakeScript);
    const fakeLies = fakeChecks.filter((c) => !c.passed && c.name.startsWith('rollback:announces-without-action'));
    assert.equal(fakeLies.length, 1, JSON.stringify(fakeChecks));
    assert.equal(fakeLies[0].severity, 'error');
    assert.equal(fakeChecks.filter((c) => c.passed && c.name.startsWith('rollback:performed')).length, 0);
  });
});

describe('infra/staging & runbook hardening directives', () => {
  it('verifies Caddyfile.staging, gatetest-staging-web@.service per-slot paths, and runbook systemd drop-in syntax', () => {
    const caddy = fs.readFileSync(CADDY_STAGING, 'utf8');
    assert.match(caddy, /\{\$STAGING_HOST\}/);
    assert.match(caddy, /\badmin\s+off\b/);
    assert.match(caddy, /protocols\s+tls1\.2\s+tls1\.3/);
    assert.match(caddy, /X-Robots-Tag\s+"noindex,\s*nofollow,\s*noarchive"/);
    assert.match(caddy, /\{\$STAGING_AUTH_USER\}\s+\{\$STAGING_AUTH_BCRYPT\}/);
    assert.match(caddy, /-Server/); assert.match(caddy, /-X-Powered-By/); assert.match(caddy, /-Via/);
    assert.match(caddy, /max_size\s+26MB/);
    assert.match(caddy, /reverse_proxy\s+127\.0\.0\.1:\{\$STAGING_ACTIVE_PORT:3001\}/);
    assert.match(caddy, /lb_try_duration\s+20s/);
    assert.doesNotMatch(caddy, /\$2[aby]\$\d{2}\$/);

    const unitText = fs.readFileSync(SYSTEMD_SLOT_UNIT, 'utf8');
    const audit = auditSystemdUnitHardening('gatetest-staging-web@.service', unitText, { requireStrictProtectSystem: true });
    assert.equal(audit.status, 'PASSED', JSON.stringify(audit.violations));
    assert.equal(audit.user, 'gatetest');
    assert.match(unitText, /WorkingDirectory=\/opt\/gatetest\/releases\/slot-%i\/website/);
    assert.match(unitText, /ReadWritePaths=-\/opt\/gatetest\/releases\/slot-%i\/website\/\.next\/cache/);
    assert.match(unitText, /ReadWritePaths=-\/opt\/gatetest\/releases\/slot-%i\/website\/\.next\/server\/app/);
    assert.match(unitText, /Environment=PORT=%i/);
    assert.match(unitText, /MemoryMax=2G/);
    assert.match(unitText, /CapabilityBoundingSet=\s*$/m);

    const runbook = fs.readFileSync(RUNBOOK_MD, 'utf8');
    assert.match(runbook, /\[Service\]\\nEnvironment=STAGING_ACTIVE_PORT=%s/);
    assert.match(runbook, /systemctl daemon-reload && systemctl restart caddy/);
    assert.doesNotMatch(runbook, /systemctl reload caddy/);
  });
});
