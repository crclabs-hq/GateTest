'use strict';
/**
 * Control-pair proof for Issue #32129:
 * Playwright's Node driver creates `playwright-artifacts-*` and
 * `playwright_chromiumdev_profile-*` inside THIS process's `os.tmpdir()`
 * BEFORE checking whether Chromium exists or spawning the browser (so
 * `src/core/browser-launcher.js`'s child-process `env.TMPDIR` cannot catch
 * them when Chromium is missing or a launch fails/times out).
 *
 * `tests/helpers/live-fixture.js` isolates the test process's `os.tmpdir()`
 * via `useProcessTempDir('gt-live-pw-')` so those dirs are always swept on
 * process exit, leaving 0 entries in the runner's per-file `TMPDIR`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'scripts', 'run-tests.js');
const LIVE_FIXTURE = path.join(ROOT, 'tests', 'helpers', 'live-fixture.js');

function runUnderRunner(files, extraEnv = {}) {
  const r = spawnSync(
    process.execPath,
    [RUNNER, '--timeout', '60000', '--file-timeout', '90000', ...files],
    {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, GATETEST_REQUIRE_BROWSER: '', ...extraEnv },
    },
  );
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function writeChildTest(name, body) {
  const dir = makeTempDir('gt-live-fixture-ctrl-');
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, 'utf8');
  return file;
}

describe('live-fixture TMPDIR isolation (#32129)', () => {
  it('POSITIVE CONTROL — launchBrowser() isolates os.tmpdir() via useProcessTempDir so Playwright artifacts are swept on exit', () => {
    const emptyBrowsers = makeTempDir('gt-empty-pw-');
    const child = writeChildTest('live-fixture-positive.test.js', [
      "'use strict';",
      "const { test } = require('node:test');",
      "const assert = require('node:assert/strict');",
      "const fs = require('node:fs');",
      "const os = require('node:os');",
      "const path = require('node:path');",
      `const { launchBrowser } = require(${JSON.stringify(LIVE_FIXTURE)});`,
      '',
      "test('launchBrowser isolates process TMPDIR and sweeps leftover playwright dirs on exit', async () => {",
      '  const runnerTmp = os.tmpdir();',
      '  const env = await launchBrowser();',
      '  if (env.browser) await env.browser.close();',
      '  const isolatedTmp = os.tmpdir();',
      "  assert.notEqual(isolatedTmp, runnerTmp, 'os.tmpdir() must move off the runner TMPDIR');",
      "  assert.equal(path.dirname(isolatedTmp), runnerTmp, 'isolated dir must live under the runner TMPDIR');",
      "  assert.ok(path.basename(isolatedTmp).startsWith('gt-live-pw-'), `unexpected prefix: ${isolatedTmp}`);",
      '  // Simulate Playwright driver leaving both artifact and profile dirs behind in os.tmpdir().',
      "  fs.mkdirSync(path.join(isolatedTmp, 'playwright-artifacts-sim001'));",
      "  fs.mkdirSync(path.join(isolatedTmp, 'playwright_chromiumdev_profile-sim001'));",
      '  // Calling launchBrowser() a second time in the same process reuses the isolated dir (no nesting).',
      '  const env2 = await launchBrowser();',
      '  if (env2.browser) await env2.browser.close();',
      '  assert.equal(os.tmpdir(), isolatedTmp);',
      '});',
      '',
    ].join('\n'));

    const { code, out } = runUnderRunner([child], { PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers });
    assert.equal(code, 0, out);
    assert.match(out, /^# files that left temp entries 0$/m, out);
    assert.match(out, /SUITE: PASSED/, out);
  });

  it('POSITIVE CONTROL — real tests/not-checked-live-table.test.js leaves 0 temp entries when Chromium is absent (mutation-nightly scenario)', () => {
    const emptyBrowsers = makeTempDir('gt-empty-pw-table-');
    const { code, out } = runUnderRunner(['tests/not-checked-live-table.test.js'], {
      PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers,
    });
    assert.equal(code, 0, out);
    assert.match(out, /^# files that left temp entries 0$/m, out);
    assert.match(out, /SUITE: PASSED/, out);
  });

  it('NEGATIVE CONTROL — without useProcessTempDir, leaked playwright dirs in runner TMPDIR fail scripts/run-tests.js', () => {
    const child = writeChildTest('live-fixture-negative.test.js', [
      "'use strict';",
      "const { test } = require('node:test');",
      "const fs = require('node:fs');",
      "const os = require('node:os');",
      "const path = require('node:path');",
      '',
      "test('leaves playwright dirs directly in runner TMPDIR without isolation', () => {",
      "  fs.mkdirSync(path.join(os.tmpdir(), 'playwright-artifacts-leaked'));",
      "  fs.mkdirSync(path.join(os.tmpdir(), 'playwright_chromiumdev_profile-leaked'));",
      '});',
      '',
    ].join('\n'));

    const { code, out } = runUnderRunner([child]);
    assert.equal(code, 1, out);
    assert.match(out, /^# files that left temp entries 1$/m, out);
    assert.match(out, /playwright-artifacts-leaked/, out);
    assert.match(out, /playwright_chromiumdev_profile-leaked/, out);
    assert.doesNotMatch(out, /SUITE: PASSED/, out);
  });
});
