/**
 * E2E Module - End-to-end test execution.
 * Integrates with Playwright, Cypress, or Puppeteer.
 */

const BaseModule = require('./base-module');
const fs = require('fs');
const path = require('path');
const { isPassingTestLine } = require('../core/toolchain-signals');
const { stabilizeToolOutput } = require('../core/volatile-text');
const { customerSuiteEnv } = require('../core/suite-env');

// Signals that the E2E run never reached a journey: the browser binary is not
// installed (Playwright's own wording, and its remedy line), or the app under
// test refused the connection (Playwright's `net::ERR_CONNECTION_REFUSED` from
// a launched browser, or Node's `connect ECONNREFUSED` from `request`/webServer).
const E2E_ENV_RE = /Executable doesn't exist at|npx playwright install|Looks like Playwright (?:Test|Library) or Playwright was just installed|browserType\.launch:[^\n]*(?:doesn't exist|not installed)|ECONNREFUSED|ERR_CONNECTION_REFUSED/i;

// Proof a journey RAN and an assertion failed: an `expect(...)` matcher error
// with its Expected/Received pair, or an AssertionError. A real failure
// beside environment noise keeps the module blocking — the control pair in
// tests/e2e-environment-not-checked.test.js.
const E2E_ASSERTION_RE = /Error:\s*(?:expect\(|expect\.)|\bexpect\((?:received|locator|page)\)|\bAssertionError\b|^\s*(?:Expected|Received)(?: string| value| pattern)?:/im;

// A line reporting a test that PASSED carries the test's name, not the
// runner's error (a passing test named "ECONNREFUSED is retried" must not
// turn a red run into "not checked") — dropped before the signal is asked,
// the same filter unit-tests applies via src/core/toolchain-signals.js.
function withoutPassingLines(out) {
  return String(out || '').split(/\r?\n/).filter((l) => !isPassingTestLine(l)).join('\n');
}

function looksLikeE2eEnvironmentFailure(out) {
  const text = withoutPassingLines(out);
  return E2E_ENV_RE.test(text) && !E2E_ASSERTION_RE.test(text);
}

function firstE2eEnvironmentLine(out) {
  const line = withoutPassingLines(out).split(/\r?\n/).map((l) => l.trim()).find((l) => E2E_ENV_RE.test(l));
  return stabilizeToolOutput(line || 'environment unavailable').slice(0, 200);
}

class E2eModule extends BaseModule {
  constructor() {
    super('e2e', 'End-to-End Test Execution');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;

    // Detect E2E framework
    const framework = this._detectFramework(projectRoot);

    if (!framework) {
      result.addCheck('e2e:detect', true, {
        notApplicable: true,
        message: 'No E2E framework detected — install Playwright: npm init playwright@latest',
      });
      return;
    }

    result.addCheck('e2e:framework', true, { message: `Detected: ${framework.name}` });

    // Never let `npx` DOWNLOAD a framework: on a fresh clone with no
    // node_modules, `npx cypress run` spent 108 s fetching Cypress and then
    // reported a blocking "E2E tests failed" (2026-08-18 audit). If the
    // package is not installed the honest result is a skip.
    // A custom `test:e2e` / `e2e` script names no package to look for; its
    // dependencies are installed when node_modules is. (Tallrig 2026-10-02:
    // `framework.packages` was undefined here and the module crashed.)
    const installed = (framework.packages || []).length > 0
      ? framework.packages.some((pkg) => fs.existsSync(path.join(projectRoot, 'node_modules', ...pkg.split('/'))))
      : fs.existsSync(path.join(projectRoot, 'node_modules'));
    if (!installed) {
      result.addCheck('e2e:run', true, {
        severity: 'info',
        notChecked: true,
        message: `Skipped — ${framework.name} is configured but not installed in this environment (no node_modules); E2E is deferred to CI`,
        suggestion: 'Run "npm ci" before scanning to include E2E results',
      });
      return;
    }

    const { exitCode, stdout, stderr } = this._exec(framework.command, {
      cwd: projectRoot,
      timeout: 600000, // 10 minutes for E2E
      env: customerSuiteEnv(),
    });

    if (exitCode === 0) {
      result.addCheck('e2e:run', true, { message: `${framework.name} E2E tests passed` });
    } else if (looksLikeE2eEnvironmentFailure(stdout + stderr)) {
      // The browser never launched, or nothing listens where baseURL points:
      // the scan box failed, not the customer's journeys (Gluecron
      // 2026-10-03: 11 of 11 failures were `browserType.launch: Executable
      // doesn't exist` with nothing on :3000, reported as a blocking "E2E
      // tests failed"). Three-state: not checked, said out loud, never a
      // pass and never a block — the same shape as unit-tests'
      // `toolchain-not-checked`.
      const out = stdout + stderr;
      result.addCheck('e2e:env-not-checked', false, {
        severity: 'warning',
        message: `${framework.name} E2E tests could not run in this environment: ${firstE2eEnvironmentLine(out)}; not checked`,
        details: out.split(/\r?\n/).slice(-30),
        suggestion: 'Run the scan where the browsers are installed (npx playwright install) and the app under test is listening on its baseURL (CI) to include E2E results.',
      });
    } else {
      result.addCheck('e2e:run', false, {
        message: `${framework.name} E2E tests failed`,
        details: (stdout + stderr).split(/\r?\n/).slice(-30),
        suggestion: 'Fix failing E2E tests — check screenshots/traces for details',
      });
    }
  }

  _detectFramework(projectRoot) {
    const frameworks = [
      {
        name: 'Playwright',
        configs: ['playwright.config.ts', 'playwright.config.js'],
        packages: ['@playwright/test', 'playwright'],
        command: 'npx --no-install playwright test 2>&1',
      },
      {
        name: 'Cypress',
        configs: ['cypress.config.ts', 'cypress.config.js', 'cypress.json'],
        packages: ['cypress'],
        command: 'npx --no-install cypress run 2>&1',
      },
      {
        name: 'Puppeteer',
        configs: ['.puppeteerrc.cjs', '.puppeteerrc.js'],
        packages: ['jest'],
        command: 'npx --no-install jest --config jest.puppeteer.config.js 2>&1',
      },
    ];

    for (const fw of frameworks) {
      if (fw.configs.some(c => fs.existsSync(path.join(projectRoot, c)))) {
        return fw;
      }
    }

    // Check package.json for E2E scripts
    const pkgPath = path.join(projectRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        if (pkg.scripts?.['test:e2e'] || pkg.scripts?.e2e) {
          return {
            name: 'Custom E2E',
            command: pkg.scripts['test:e2e'] ? 'npm run test:e2e 2>&1' : 'npm run e2e 2>&1',
          };
        }
      } catch { /* error-ok — unreadable package.json — the syntax module reports it; this check has nothing to read */ }
    }

    return null;
  }
}

module.exports = E2eModule;
