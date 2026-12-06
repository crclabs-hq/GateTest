'use strict';

/**
 * Onboarding PR 13, "one build stamp" (docs/onboarding-audit/05-synthesis.md
 * §7 item 13, §9 gap 19).
 *
 * Measured 2026-10-08 on gatetest.io: `/api/platform-status` said commit
 * `3d6650a8` while a `/web` result's `build` said `14d6696c`, for the same
 * deploy. Both used the same precedence (`GIT_COMMIT`, then build-info.json)
 * but the platform-status route read it ONCE at module load and the web-scan
 * routes read it per call through `engineBuild()`. A report's provenance has
 * to name the commit the status endpoint names.
 *
 * Proof (the PR's "Proof" line): `platform-status.commit === complete.build`
 * on a fixture build. Run against the REAL handlers: `/api/platform-status`
 * GET and `/api/web/scan/stream` POST (its `complete` SSE event), plus the
 * public `/api/status` body, with only their outside seams replaced. The
 * fixture build is a build-info.json served from the require cache and a
 * `GIT_COMMIT` set or unset around it.
 *
 * The control that fails on the old code is "a commit injected after the
 * routes loaded": the old platform-status route kept the commit it read at
 * module load, so it disagreed with `complete.build`.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');
const { loadHealthReader } = require('./helpers/platform-health-reader');

const BUILD_INFO = path.join(WEB, 'app', 'data', 'build-info.json');
const ENGINE_BUILD = path.join(WEB, 'app', 'lib', 'engine-build.js');
const STAMP_ENV = ['GIT_COMMIT', 'APP_VERSION', 'GATETEST_STATUS_TOKEN'];

const SHA_BAKED = 'b'.repeat(40);
const SHA_INJECTED = 'c0ffee0'.padEnd(40, '1');
const BAKED = { version: '9.8.7', commit: SHA_BAKED, shortCommit: SHA_BAKED.slice(0, 7), builtAt: '2026-10-15T00:00:00.000Z' };

// ── the fixture build ───────────────────────────────────────────────────────

/** Serve `info` as app/data/build-info.json and make engine-build.js re-read it. */
function useBuildInfo(info) {
  delete require.cache[ENGINE_BUILD];
  const m = new Module(BUILD_INFO, module);
  m.filename = BUILD_INFO;
  m.loaded = true;
  m.exports = info;
  require.cache[BUILD_INFO] = m;
}

const savedEnv = {};
function setEnv(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// ── the three surfaces, loaded for real ─────────────────────────────────────

const nextServer = { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } };

const CONSOLE_FIXTURE = { status: 'not_checked', reason: 'fixture' };

function loadPlatformStatus(consoleSchema = CONSOLE_FIXTURE) {
  return loadTsRoute('app/api/platform-status/route.ts', {
    '@/app/lib/control/migrate': { readConsoleSchemaStatus: async () => consoleSchema },
    'next/server': nextServer,
    '@/app/lib/tallrig-push-event-store': { lastTallrigDeploy: () => null },
    '@/app/lib/pull-deploy-status': { readLastPullDeploy: () => ({ result: 'unknown', reason: 'fixture' }) },
    '@/app/lib/db': { getDb: () => { throw new Error('no database in this fixture'); } },
    '@/app/lib/platform-health-read': loadHealthReader(),
  }).GET;
}

function loadStatus() {
  return loadTsRoute('app/api/status/route.ts', {
    'next/server': nextServer,
    '@/app/lib/admin-auth': { isAdminRequestAsync: () => false },
    '@/app/lib/admin-signin-posture': { adminSigninPosture: () => ({ emails: false, usernames: false, password: false, note: 'fixture' }) },
    '@/app/lib/scan-worker': { isAuthorisedTick: () => false },
    '@/app/lib/platform-health-read': loadHealthReader(),
    '@/app/lib/db': { getDb: () => ({}) },
  }).GET;
}

let engineFile;

/** A GateTest stand-in: one checked module, no findings. */
function writeFakeEngine() {
  engineFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'one-build-stamp-engine-')), 'engine.js');
  fs.writeFileSync(engineFile, [
    'class GateTest {',
    '  constructor(root, opts) { this.opts = opts; this.config = { set() {}, data: {} }; }',
    '  init() { return this; }',
    '  async runSuite() {',
    "    const r = { module: 'webHeaders', checks: [{ name: 'web-headers:hsts-present', passed: true, severity: 'info' }] };",
    "    this.opts.onProgress('module:end', { ...r, toJSON: () => r });",
    "    return { results: [r], gateStatus: 'PASSED' };",
    '  }',
    '}',
    'module.exports = { GateTest };',
    '',
  ].join('\n'));
}

function loadWebScanStream() {
  return loadTsRoute('app/api/web/scan/stream/route.ts', {
    '@/app/lib/full-report-auth': { resolveFullReportAccess: async () => false, checkFullReportAccessState: async () => ({ access: 'denied', reason: 'no_session' }) },
    '@/app/lib/web-runtime-gate': { gateRuntimeScan: async () => ({ status: 'unavailable', reason: 'not-configured' }) },
    '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(u) }) },
    '@/app/lib/engine-entry-resolver.js': { resolveEngineEntry: () => engineFile },
    '@/app/lib/live-scan-config': { fetchLivePage: async () => null, applyLiveScanConfig: () => {}, resolvePageContent: require('../website/app/lib/live-scan-config').resolvePageContent },
    '@lib/rate-limit': { createLimiter: () => ({ guard: async () => ({ allowed: true }) }), PRESETS: { webScan: {} } },
  }).POST;
}

/** Run a web scan through the real stream handler; return its `complete` event. */
async function completeEvent(POST) {
  const res = await POST({
    headers: { get: () => null },
    json: async () => ({ url: 'https://target.example' }),
  });
  const text = await res.text();
  const block = text.split('\n\n').find((b) => b.startsWith('event: complete\n'));
  assert.ok(block, `the stream sent no complete event:\n${text.slice(0, 600)}`);
  return JSON.parse(block.slice(block.indexOf('data: ') + 'data: '.length));
}

function loadAll() {
  return { platformStatus: loadPlatformStatus(), status: loadStatus(), stream: loadWebScanStream() };
}

async function readAll(routes) {
  const platform = (await routes.platformStatus()).body;
  const status = (await routes.status({ url: 'http://localhost/api/status', headers: { get: () => null } })).body;
  const complete = await completeEvent(routes.stream);
  return { platform, status, complete };
}

before(() => {
  for (const k of STAMP_ENV) savedEnv[k] = process.env[k];
  for (const k of STAMP_ENV) delete process.env[k];
  writeFakeEngine();
});
after(() => {
  for (const k of STAMP_ENV) setEnv(k, savedEnv[k]);
  delete require.cache[BUILD_INFO];
  delete require.cache[ENGINE_BUILD];
  try { fs.rmSync(path.dirname(engineFile), { recursive: true, force: true }); } catch { /* error-ok — temp dir cleanup */ }
});

// ── the proof ───────────────────────────────────────────────────────────────

describe('one build stamp: platform-status.commit === complete.build (onboarding PR 13)', () => {
  let routes;

  before(() => {
    useBuildInfo(BAKED);
    routes = loadAll();
  });

  it('a baked build: every surface names the build-info commit', async () => {
    const { platform, status, complete } = await readAll(routes);
    assert.equal(platform.commit, SHA_BAKED);
    assert.equal(complete.build, platform.commit, 'complete.build must equal platform-status.commit');
    assert.equal(status.commit, platform.commit, '/api/status must name the same commit');
    assert.equal(platform.version, BAKED.version);
    assert.equal(status.version, platform.version);
    assert.equal(platform.builtAt, BAKED.builtAt);
  });

  it('a commit injected AFTER the routes loaded reaches every surface (fails on the module-load read)', async () => {
    setEnv('GIT_COMMIT', SHA_INJECTED);
    setEnv('APP_VERSION', '9.8.8');
    try {
      const { platform, status, complete } = await readAll(routes);
      assert.equal(complete.build, SHA_INJECTED, 'control: the per-call reader sees the new commit');
      assert.equal(platform.commit, complete.build, 'platform-status.commit === complete.build');
      assert.equal(status.commit, complete.build);
      assert.equal(platform.version, '9.8.8');
      assert.equal(status.version, '9.8.8');
    } finally {
      setEnv('GIT_COMMIT', undefined);
      setEnv('APP_VERSION', undefined);
    }
  });

  it('a blank GIT_COMMIT counts as unset: no surface reports an empty commit', async () => {
    setEnv('GIT_COMMIT', '  ');
    try {
      const { platform, status, complete } = await readAll(routes);
      assert.equal(platform.commit, SHA_BAKED);
      assert.equal(complete.build, platform.commit);
      assert.equal(status.commit, platform.commit);
    } finally {
      setEnv('GIT_COMMIT', undefined);
    }
  });

  it('no stamp at all: every surface says "unknown", never a blank or a guess', async () => {
    useBuildInfo({});
    try {
      const { platform, status, complete } = await readAll(loadAll());
      assert.equal(platform.commit, 'unknown');
      assert.equal(complete.build, 'unknown');
      assert.equal(status.commit, 'unknown');
      assert.equal(platform.version, 'dev');
      assert.equal(platform.builtAt, null);
    } finally {
      useBuildInfo(BAKED);
    }
  });
});

// ── one definition, imported (Doctrine #4) ──────────────────────────────────

/** A stamp read anywhere but the one definition. */
const SECOND_STAMP = /process\.env\.(GIT_COMMIT|APP_VERSION)\b|process\.env\[\s*["'](GIT_COMMIT|APP_VERSION)["']\s*\]|buildInfo\.(commit|builtAt)\b/;

function sourceFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx|js|cjs|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('one build stamp: no second reader in website/app', () => {
  it('control pair: the pattern fires on the old platform-status line and stays quiet on a name list and prose', () => {
    assert.match('const COMMIT = process.env.GIT_COMMIT ?? buildInfo.commit ?? "unknown";', SECOND_STAMP);
    assert.match('builtAt: buildInfo.builtAt ?? null,', SECOND_STAMP);
    assert.match("version: process.env['APP_VERSION'],", SECOND_STAMP);
    assert.doesNotMatch("names: ['NODE_ENV', 'APP_VERSION', 'GIT_COMMIT'],", SECOND_STAMP);
    assert.doesNotMatch('// this route used to read GIT_COMMIT once at module load', SECOND_STAMP);
  });

  it('only app/lib/engine-build.js reads GIT_COMMIT, APP_VERSION or the baked commit', () => {
    const offenders = sourceFiles(path.join(WEB, 'app'))
      .filter((f) => f !== ENGINE_BUILD)
      .flatMap((f) => fs.readFileSync(f, 'utf8').split('\n')
        .map((line, i) => (SECOND_STAMP.test(line) ? `${path.relative(WEB, f).replace(/\\/g, '/')}:${i + 1}: ${line.trim()}` : null))
        .filter(Boolean));
    assert.deepEqual(offenders, [], `import buildStamp()/engineBuild() from app/lib/engine-build.js instead:\n${offenders.join('\n')}`);
  });
});

describe('platform-status carries the console schema section (ADR-015 section 8.4)', () => {
  const states = [
    { status: 'current', applied: 18, latest: '0034_control_jobs.sql' },
    { status: 'behind', applied: 16, latest: '0034_control_jobs.sql', pending: 2, firstPending: '0033_self_scan_runs.sql' },
    { status: 'not_checked', reason: 'ledger unreadable' },
  ];
  for (const state of states) {
    it(`${state.status}: consoleSchema is the reader's answer, beside schema`, async () => {
      const res = await loadPlatformStatus(state)();
      assert.deepEqual(res.body.consoleSchema, state);
      assert.ok('schema' in res.body);
    });
  }
});
