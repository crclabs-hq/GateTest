'use strict';
/**
 * The pure decisions behind website/playwright.config.ts and the env the
 * Playwright server runs with (website/e2e/fixtures/ci-config.ts,
 * e2e-env.ts, fixture-server.cjs, print-e2e-env.cjs), each with a control
 * pair (docs/DOCTRINE.md §3). Why they exist (ledger watch-e2e-not-gated,
 * measured 2026-10-24): the matrix was never run by a workflow, and the
 * config's `next dev` server was OOM-killed at 12.7 GB mid-run and missed
 * its own 120 s timeout on a cold compile — so on CI the config serves a
 * production build with `next start`, honours E2E_WORKERS, reports on one
 * line, and mints a throwaway admin password so a job stores no secret.
 *
 * The config itself imports @playwright/test and the matrix helpers (React
 * components), so it is not loaded here; its SOURCE is pinned to import
 * these helpers rather than spell its own copies (Doctrine §4).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const WEBSITE = path.join(ROOT, 'website');
const FIXTURES = path.join(WEBSITE, 'e2e', 'fixtures');

const ci = require(path.join(FIXTURES, 'ci-config.ts'));
const env = require(path.join(FIXTURES, 'e2e-env.ts'));
const { isFixtureServer, FIXTURES_DIR } = require(path.join(FIXTURES, 'fixture-server.cjs'));

describe('ci-config: which server, how long to wait', () => {
  it('control pair: `dev` locally, `start` on CI', () => {
    assert.equal(ci.serverModeFrom({}), 'dev');
    assert.equal(ci.serverModeFrom({ CI: '1' }), 'start');
    assert.equal(ci.serverModeFrom({ CI: 'true' }), 'start');
  });

  it('E2E_SERVER names the mode explicitly, on CI or off; anything else throws', () => {
    assert.equal(ci.serverModeFrom({ E2E_SERVER: 'start' }), 'start');
    assert.equal(ci.serverModeFrom({ CI: '1', E2E_SERVER: 'dev' }), 'dev');
    assert.equal(ci.serverModeFrom({ CI: '1', E2E_SERVER: '' }), 'start', 'empty is unset');
    assert.throws(() => ci.serverModeFrom({ E2E_SERVER: 'prod' }), /E2E_SERVER must be "dev" or "start", got "prod"/);
    assert.throws(() => ci.serverModeFrom({ E2E_SERVER: 'Start' }), /E2E_SERVER/);
  });

  it('control pair: the command is `next start` for start and `next dev` for dev, on the given port', () => {
    assert.equal(ci.serverCommand('start', 3123), 'npm run start -- --port 3123');
    assert.equal(ci.serverCommand('dev', 3123), 'npm run dev -- --port 3123');
  });

  it('a production server gets a shorter wait than a cold dev compile, and both are bounded', () => {
    assert.equal(ci.serverTimeoutMs('dev'), 120_000);
    assert.equal(ci.serverTimeoutMs('start'), 60_000);
    assert.ok(ci.serverTimeoutMs('start') < ci.serverTimeoutMs('dev'));
  });
});

describe('ci-config: workers', () => {
  it('control pair: 1 on CI, Playwright\'s default locally, when E2E_WORKERS is unset or empty', () => {
    assert.equal(ci.workersFrom({ CI: '1' }), 1);
    assert.equal(ci.workersFrom({}), undefined);
    assert.equal(ci.workersFrom({ CI: '1', E2E_WORKERS: '' }), 1);
  });

  it('E2E_WORKERS, a positive integer, wins on CI and off', () => {
    assert.equal(ci.workersFrom({ CI: '1', E2E_WORKERS: '2' }), 2);
    assert.equal(ci.workersFrom({ E2E_WORKERS: '4' }), 4);
    assert.equal(ci.workersFrom({ E2E_WORKERS: '10' }), 10);
  });

  it('anything that is not a positive integer throws with the value, never a silent fallback', () => {
    for (const bad of ['0', '-1', '1.5', 'two', ' 2', '2 ', '02', '1e1']) {
      assert.throws(() => ci.workersFrom({ CI: '1', E2E_WORKERS: bad }), new RegExp(`E2E_WORKERS must be a positive integer, got ${JSON.stringify(bad).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), bad);
    }
  });
});

describe('ci-config: reporters', () => {
  it('control pair: `line` on CI, `html` locally', () => {
    assert.deepEqual(ci.reporterFrom({ CI: '1' }), [['line']]);
    assert.deepEqual(ci.reporterFrom({}), [['html']]);
  });

  it('E2E_HTML_REPORT=1 adds an html report on CI that never opens; any other value, or no CI, changes nothing', () => {
    assert.deepEqual(ci.reporterFrom({ CI: '1', E2E_HTML_REPORT: '1' }), [['line'], ['html', { open: 'never' }]]);
    assert.deepEqual(ci.reporterFrom({ CI: '1', E2E_HTML_REPORT: '0' }), [['line']]);
    assert.deepEqual(ci.reporterFrom({ CI: '1', E2E_HTML_REPORT: 'true' }), [['line']]);
    assert.deepEqual(ci.reporterFrom({ E2E_HTML_REPORT: '1' }), [['html']]);
  });
});

describe('fixture-server: the one localhost + .invalid rule', () => {
  const fixture = { NEXT_PUBLIC_BASE_URL: 'http://localhost:3000', DATABASE_URL: 'postgresql://e2e:e2e@db.e2e.invalid/gatetest' };

  it('control pair: the fixture pair is a fixture server; a real database or a real site is not', () => {
    assert.equal(isFixtureServer(fixture), true);
    assert.equal(isFixtureServer({ ...fixture, NEXT_PUBLIC_BASE_URL: 'http://127.0.0.1:3000' }), true);
    assert.equal(isFixtureServer({ ...fixture, DATABASE_URL: 'postgresql://u:p@ep-1.us-east-2.aws.neon.tech/db' }), false, 'a real database host');
    assert.equal(isFixtureServer({ ...fixture, NEXT_PUBLIC_BASE_URL: 'https://gatetest.io' }), false, 'a real site');
    assert.equal(isFixtureServer({ ...fixture, DATABASE_URL: 'postgresql://u:p@invalid.example.com/db' }), false, '.invalid must be the TLD');
  });

  it('a missing or unparseable value is not a fixture server', () => {
    assert.equal(isFixtureServer({}), false);
    assert.equal(isFixtureServer({ NEXT_PUBLIC_BASE_URL: 'localhost', DATABASE_URL: fixture.DATABASE_URL }), false);
    assert.equal(isFixtureServer({ NEXT_PUBLIC_BASE_URL: fixture.NEXT_PUBLIC_BASE_URL, DATABASE_URL: 'not a url' }), false);
  });

  it('FIXTURES_DIR is the fixtures directory, and upstream-fakes.cjs applies the same rule', () => {
    assert.equal(FIXTURES_DIR, FIXTURES);
    const fakes = fs.readFileSync(path.join(FIXTURES, 'upstream-fakes.cjs'), 'utf8');
    assert.match(fakes, /require\('\.\/fixture-server\.cjs'\)/);
    assert.match(fakes, /isFixtureServer\(process\.env\)/);
    assert.doesNotMatch(fakes, /endsWith\('\.invalid'\)/, 'no private copy of the rule');
  });
});

describe('e2e-env: the server env', () => {
  it('is the fixture environment by construction, names the preload by its absolute path, and keeps inherited NODE_OPTIONS', () => {
    const server = env.e2eServerEnv('http://localhost:3123', 3123, { NODE_OPTIONS: '--max-old-space-size=4096' });
    assert.equal(isFixtureServer(server), true);
    assert.equal(server.NEXT_PUBLIC_BASE_URL, 'http://localhost:3123');
    assert.equal(server.NODE_OPTIONS, `--max-old-space-size=4096 --require "${path.join(FIXTURES, 'upstream-fakes.cjs').replace(/\\/g, '/')}"`);
    assert.ok(fs.existsSync(path.join(FIXTURES, 'upstream-fakes.cjs')));
    assert.equal(env.e2eServerEnv('http://localhost:3123', 3123, {}).NODE_OPTIONS, `--require "${path.join(FIXTURES, 'upstream-fakes.cjs').replace(/\\/g, '/')}"`);
    assert.equal(server.GATETEST_E2E_FAKE_DB_FILE, env.e2eFakeDbFile(3123));
    assert.equal(server.SESSION_SECRET, env.E2E_SESSION_SECRET);
    assert.equal('GATETEST_ADMIN_PASSWORD' in server, false, 'the server env alone carries no admin password');
  });

  it('is pure: the same input gives the same answer', () => {
    assert.deepEqual(env.e2eServerEnv('http://localhost:1', 1, {}), env.e2eServerEnv('http://localhost:1', 1, {}));
  });
});

describe('e2e-env: the run env (what the specs read)', () => {
  it('control pair: an exported GATETEST_ADMIN_PASSWORD is used verbatim; none → a throwaway value', () => {
    const explicit = env.e2eRunEnv('http://localhost:3123', 3123, { GATETEST_ADMIN_PASSWORD: 'my-local-test-password' });
    assert.equal(explicit.GATETEST_ADMIN_PASSWORD, 'my-local-test-password');
    const minted = env.e2eRunEnv('http://localhost:3123', 3123, {});
    assert.equal(typeof minted.GATETEST_ADMIN_PASSWORD, 'string');
    assert.ok(minted.GATETEST_ADMIN_PASSWORD.length >= 20, 'long enough to be a password');
    assert.match(minted.GATETEST_ADMIN_PASSWORD, /^[A-Za-z0-9_-]+$/, 'URL-safe, no quoting hazards');
  });

  it('the throwaway value is random, never a fixture constant, and differs from run to run', () => {
    const a = env.e2eRunEnv('http://localhost:3123', 3123, {}).GATETEST_ADMIN_PASSWORD;
    const b = env.e2eRunEnv('http://localhost:3123', 3123, {}).GATETEST_ADMIN_PASSWORD;
    assert.notEqual(a, b);
    for (const constant of [env.E2E_SESSION_SECRET, 'e2e-github-client-secret', 'e2e-github-client-id', env.E2E_BUILD.commit]) {
      assert.notEqual(a, constant);
    }
    assert.equal(env.throwawayAdminPassword() === env.throwawayAdminPassword(), false);
  });

  it('control: a server env that is NOT the fixture environment mints nothing', () => {
    // Unreachable from the config (e2eServerEnv always builds the fixture pair) —
    // defence in depth, and the "always mint" mutant must fail here.
    const real = env.e2eRunEnv('https://gatetest.io', 3000, {});
    assert.equal(real.GATETEST_ADMIN_PASSWORD, undefined);
    assert.equal('GATETEST_ADMIN_PASSWORD' in real, false);
    assert.equal(real.E2E_SESSION_SECRET, env.E2E_SESSION_SECRET, 'the session secret is still the fixture constant');
    assert.equal(env.e2eRunEnv('https://gatetest.io', 3000, { GATETEST_ADMIN_PASSWORD: 'exported' }).GATETEST_ADMIN_PASSWORD, 'exported', 'an export is still verbatim');
  });

  it('an empty export counts as none (an `export GATETEST_ADMIN_PASSWORD=` in a job must not sign in with "")', () => {
    const r = env.e2eRunEnv('http://localhost:3123', 3123, { GATETEST_ADMIN_PASSWORD: '' });
    assert.ok(r.GATETEST_ADMIN_PASSWORD.length >= 20);
  });

  it('E2E_SESSION_SECRET is the server\'s SESSION_SECRET, whatever was exported', () => {
    const r = env.e2eRunEnv('http://localhost:3123', 3123, { E2E_SESSION_SECRET: 'something-else' });
    assert.equal(r.E2E_SESSION_SECRET, r.SESSION_SECRET);
    assert.equal(r.E2E_SESSION_SECRET, env.E2E_SESSION_SECRET);
  });

  it('carries the whole server env too (one object for webServer.env and the specs)', () => {
    const r = env.e2eRunEnv('http://localhost:3123', 3123, { GATETEST_ADMIN_PASSWORD: 'x' });
    const server = env.e2eServerEnv('http://localhost:3123', 3123, { GATETEST_ADMIN_PASSWORD: 'x' });
    for (const [k, v] of Object.entries(server)) assert.equal(r[k], v, k);
  });
});

describe('e2e-env: serverEnvOf — what webServer.env may carry', () => {
  it('control pair: strips exactly the two spec-facing keys and keeps every server variable', () => {
    const run = env.e2eRunEnv('http://localhost:3123', 3123, { GATETEST_ADMIN_PASSWORD: 'probe-password' });
    const server = env.serverEnvOf(run);
    assert.deepEqual(env.SPEC_ONLY_KEYS, ['GATETEST_ADMIN_PASSWORD', 'E2E_SESSION_SECRET']);
    for (const key of env.SPEC_ONLY_KEYS) assert.equal(key in server, false, key);
    assert.deepEqual(server, env.e2eServerEnv('http://localhost:3123', 3123, {}));
    assert.doesNotMatch(JSON.stringify(server), /probe-password/);
  });
});

describe('playwright.config.ts: the JSON reporter never sees the admin password', () => {
  // Playwright serialises the whole config, webServer.env included, into
  // results.json. Measured on 29ca0d12: the minted password was there (N1 of
  // the PR 6969 review). `--list --reporter=json` is the same serialisation.
  const probe = 'probe-admin-password-must-not-appear';
  const listed = spawnSync(process.execPath, [path.join(WEBSITE, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '--list', '--reporter=json'], {
    cwd: WEBSITE,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: '1', PLAYWRIGHT_PORT: '3789', GATETEST_ADMIN_PASSWORD: probe },
  });

  it('control: the listing loads the config in CI shape (next start on the port, the preload in NODE_OPTIONS)', () => {
    assert.equal(listed.status, 0, listed.stderr);
    const report = JSON.parse(listed.stdout);
    assert.equal(report.config.webServer.command, 'npm run start -- --port 3789');
    assert.match(report.config.webServer.env.NODE_OPTIONS, /--require ".*upstream-fakes\.cjs"/);
    assert.equal(report.config.webServer.env.NEXT_PUBLIC_BASE_URL, 'http://localhost:3789');
  });

  it('webServer.env carries neither GATETEST_ADMIN_PASSWORD nor E2E_SESSION_SECRET, and the exported value is nowhere in the output', () => {
    const report = JSON.parse(listed.stdout);
    for (const key of env.SPEC_ONLY_KEYS) assert.equal(key in report.config.webServer.env, false, key);
    assert.doesNotMatch(listed.stdout, new RegExp(probe));
    assert.doesNotMatch(listed.stdout, /GATETEST_ADMIN_PASSWORD/);
  });
});

describe('print-e2e-env.cjs: the env for the build step', () => {
  const script = path.join(FIXTURES, 'print-e2e-env.cjs');
  const run = (args, cwd, extraEnv = {}) =>
    spawnSync(process.execPath, ['--no-warnings', script, ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...extraEnv } });

  it('prints one shell export per server variable, from any working directory, and never the admin password', () => {
    const fromWebsite = run(['3123'], WEBSITE, { GATETEST_ADMIN_PASSWORD: 'must-not-appear' });
    assert.equal(fromWebsite.status, 0, fromWebsite.stderr);
    const fromRoot = run(['3123'], ROOT);
    assert.equal(fromRoot.stdout, fromWebsite.stdout, 'independent of cwd');
    const lines = fromWebsite.stdout.trimEnd().split('\n');
    const server = env.e2eServerEnv('http://localhost:3123', 3123, {});
    assert.equal(lines.length, Object.keys(server).length);
    for (const line of lines) assert.match(line, /^export [A-Z0-9_]+='[^']*'$/, line);
    assert.ok(lines.includes("export NEXT_PUBLIC_BASE_URL='http://localhost:3123'"));
    assert.ok(lines.some((l) => l.startsWith(`export NODE_OPTIONS='--require "${path.join(FIXTURES, 'upstream-fakes.cjs').replace(/\\/g, '/')}"'`)), 'absolute preload path');
    assert.doesNotMatch(fromWebsite.stdout, /GATETEST_ADMIN_PASSWORD|must-not-appear|E2E_SESSION_SECRET/);
  });

  it('control: a port that is not a positive integer is refused with exit 2, not exported', () => {
    const bad = run(['abc'], WEBSITE);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /port must be a positive integer/);
  });
});

describe('playwright.config.ts imports these decisions rather than spelling its own', () => {
  const src = fs.readFileSync(path.join(WEBSITE, 'playwright.config.ts'), 'utf8');

  it('uses ci-config for the command, timeout, workers and reporter, and e2e-env for the run env', () => {
    assert.match(src, /from "\.\/e2e\/fixtures\/ci-config"/);
    for (const helper of ['serverCommand(', 'serverTimeoutMs(', 'workersFrom(process.env)', 'reporterFrom(process.env)', 'e2eRunEnv(BASE_URL, PORT)']) {
      assert.ok(src.includes(helper), helper);
    }
  });

  it('webServer.env is serverEnvOf(RUN_ENV), never RUN_ENV itself', () => {
    assert.match(src, /env: serverEnvOf\(RUN_ENV\)/);
    assert.doesNotMatch(src, /env: RUN_ENV,/);
  });

  it('control: no private copy of those decisions remains in the config', () => {
    assert.doesNotMatch(src, /command: `npm run dev/);
    assert.doesNotMatch(src, /workers: process\.env\.CI \? 1 : undefined/);
    assert.doesNotMatch(src, /reporter: "html"/);
    assert.doesNotMatch(src, /e2eServerEnv\(/, 'the server env reaches the config only through e2eRunEnv');
  });

  it('the two spec-facing values are set on the runner process so every worker inherits them', () => {
    assert.match(src, /process\.env\.GATETEST_ADMIN_PASSWORD = RUN_ENV\.GATETEST_ADMIN_PASSWORD/);
    assert.match(src, /process\.env\.E2E_SESSION_SECRET = RUN_ENV\.E2E_SESSION_SECRET/);
  });
});
