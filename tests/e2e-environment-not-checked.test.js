// e2e — ENV 2 from the Gluecron scan (2026-10-03 triage): all 11 failures were
// `browserType.launch: Executable doesn't exist at /opt/pw-browsers/...` with
// nothing listening on :3000, and the module reported a BLOCKING "E2E tests
// failed". Doctrine §1: a check that could not run is "not checked", never a
// block. Control: an assertion failure with a launched browser still blocks.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const E2eModule = require('../src/modules/e2e');

async function runWith(output, exitCode = 1) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-e2e-env-'));
  try {
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { e2e: 'playwright test' } }));
    const checks = [];
    const mod = new E2eModule();
    mod._exec = () => ({ exitCode, stdout: output, stderr: '' });
    await mod.run({ addCheck: (id, passed, meta) => checks.push({ id, passed, meta: meta || {} }) }, { projectRoot: root, getModuleConfig() { return {}; } });
    return checks;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const blocking = (checks) => checks.filter((c) => c.passed === false && (c.meta.severity || 'error') === 'error');

describe('e2e — environment failures are "not checked" (Gluecron ENV 2)', () => {
  it('NEGATIVE: Playwright browser executable missing (the real Gluecron output) → warning, not blocking, says not checked', async () => {
    const checks = await runWith([
      'Running 11 tests using 1 worker',
      '  1) [chromium] › tests/e2e/smoke.spec.ts:5:1 › home loads ──────────',
      "    Error: browserType.launch: Executable doesn't exist at /opt/pw-browsers/chromium_headless_shell-1223/chrome-linux/headless_shell",
      '    ╔═════════════════════════════════════════════════════════════════════════╗',
      '    ║ Looks like Playwright Test or Playwright was just installed or updated. ║',
      '    ║ Please run the following command to download new browsers:              ║',
      '    ║     npx playwright install                                              ║',
      '    ╚═════════════════════════════════════════════════════════════════════════╝',
      '  11 failed',
    ].join('\n'));
    assert.deepStrictEqual(blocking(checks).map((c) => c.id), []);
    assert.ok(!checks.some((c) => c.id === 'e2e:run' && c.passed), 'must not be recorded as a pass');
    const nc = checks.find((c) => c.id === 'e2e:env-not-checked');
    assert.ok(nc && nc.passed === false && nc.meta.severity === 'warning', JSON.stringify(checks));
    assert.match(nc.meta.message, /not checked$/);
    assert.match(nc.meta.message, /Executable doesn't exist/);
  });

  it('NEGATIVE: ECONNREFUSED to the baseURL (nothing listening) → not checked', async () => {
    const checks = await runWith('Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/\nError: connect ECONNREFUSED 127.0.0.1:3000\n  2 failed');
    assert.deepStrictEqual(blocking(checks).map((c) => c.id), []);
    assert.ok(checks.some((c) => c.id === 'e2e:env-not-checked'));
  });

  it('CONTROL: an assertion failure with a launched browser still blocks', async () => {
    const checks = await runWith([
      'Running 1 test using 1 worker',
      '  1) [chromium] › tests/e2e/cart.spec.ts:9:1 › cart total ──────────',
      '    Error: expect(received).toHaveText(expected)',
      '    Expected string: "$10.00"',
      '    Received string: "$0.00"',
      '  1 failed',
    ].join('\n'));
    assert.deepStrictEqual(blocking(checks).map((c) => c.id), ['e2e:run']);
    assert.ok(!checks.some((c) => c.id === 'e2e:env-not-checked'));
  });

  it('CONTROL: environment noise next to a REAL assertion failure still blocks', async () => {
    const checks = await runWith([
      "Error: browserType.launch: Executable doesn't exist at /opt/pw/firefox",
      'Error: expect(received).toBe(expected)',
      'Expected: 1',
      'Received: 2',
    ].join('\n'));
    assert.deepStrictEqual(blocking(checks).map((c) => c.id), ['e2e:run']);
  });

  it('CONTROL: a plain failure with no environment signal still blocks', async () => {
    const checks = await runWith('Test timeout of 30000ms exceeded.\n  1 failed');
    assert.deepStrictEqual(blocking(checks).map((c) => c.id), ['e2e:run']);
  });

  it('CONTROL: a green run is still a pass', async () => {
    const checks = await runWith('  3 passed', 0);
    assert.ok(checks.some((c) => c.id === 'e2e:run' && c.passed === true));
  });
});
