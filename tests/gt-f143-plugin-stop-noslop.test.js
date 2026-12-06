'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const {
  evaluateNoSlopStopHook,
  buildCliArgs,
  createDefaultEntitlementCheck,
} = require('../src/core/plugin-stop-noslop');
const { formatHookOutput, parseArgs } = require('../scripts/ops/plugin-stop-noslop');

const ROOT = path.resolve(__dirname, '..');
const CLI_SCRIPT = path.join(ROOT, 'scripts', 'ops', 'plugin-stop-noslop.js');

describe('GT-F.143 plugin Stop hook for No-Slop gate', () => {
  it('Control 1 (entitled + clean diff): runs --suite no-slop --diff and returns PASSED', async () => {
    let seenArgs = null;
    const result = await evaluateNoSlopStopHook({
      projectRoot: ROOT,
      baseRef: 'merjax/main',
      entitlementCheck: async () => ({ entitled: true, checked: true }),
      runNoSlopDiff: async (ctx) => {
        seenArgs = buildCliArgs({ projectRoot: ctx.projectRoot, baseRef: ctx.baseRef });
        return {
          exitCode: 0,
          stdout: JSON.stringify({ gateStatus: 'PASSED', exitCode: 0, counts: { blocking: 0 }, issues: [] }),
        };
      },
    });
    assert.ok(Array.isArray(seenArgs), 'runner must be invoked when entitled');
    assert.ok(seenArgs.includes('--suite') && seenArgs.includes('no-slop') && seenArgs.includes('--diff'));
    assert.ok(seenArgs.includes('--since') && seenArgs.includes('merjax/main'));
    assert.equal(result.status, 'PASSED');
    assert.equal(result.allowStop, true);
    assert.equal(result.ran, true);
    assert.equal(result.blockingCount, 0);
    assert.deepEqual(result.findings, []);
  });

  it('Control 2 (entitled + blocking slop finding): returns BLOCKED with findings list', async () => {
    const result = await evaluateNoSlopStopHook({
      projectRoot: ROOT,
      entitlementCheck: async () => ({ entitled: true, checked: true }),
      runNoSlopDiff: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          gateStatus: 'BLOCKED',
          exitCode: 1,
          counts: { blocking: 1 },
          issues: [{
            id: 'noSlop:empty-handler',
            module: 'noSlop',
            ruleId: 'empty-handler',
            severity: 'error',
            blocking: true,
            file: 'src/app.js',
            line: 42,
            message: 'Empty event handler does nothing',
          }],
        }),
      }),
    });
    assert.equal(result.status, 'BLOCKED');
    assert.equal(result.allowStop, false);
    assert.equal(result.ran, true);
    assert.equal(result.blockingCount, 1);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].file, 'src/app.js');
    assert.equal(result.findings[0].line, 42);
    assert.equal(result.findings[0].ruleId, 'empty-handler');
    assert.match(result.message, /No-Slop gate BLOCKED.*src\/app\.js:42/);
    assert.deepEqual(formatHookOutput(result), { decision: 'block', reason: result.message });
  });

  it('Control 3 (no entitlement / missing key): skips runner and reports NOT_CHECKED honestly', async () => {
    let calls = 0;
    const unentitled = await evaluateNoSlopStopHook({
      entitlementCheck: async () => ({ entitled: false, checked: true, reason: 'missing no-slop entitlement' }),
      runNoSlopDiff: async () => { calls += 1; return { exitCode: 0 }; },
    });
    assert.equal(calls, 0, 'must not run no-slop gate when unentitled');
    assert.equal(unentitled.status, 'NOT_CHECKED');
    assert.equal(unentitled.allowStop, true);
    assert.equal(unentitled.ran, false);
    assert.ok(unentitled.reason.length > 0);
    assert.match(unentitled.message, /^No-Slop gate NOT CHECKED:/);
    assert.doesNotMatch(unentitled.message, /PASSED|✓|✅/);

    const missingKey = await evaluateNoSlopStopHook({
      env: {},
      runNoSlopDiff: async () => { calls += 1; return { exitCode: 0 }; },
    });
    assert.equal(calls, 0);
    assert.equal(missingKey.status, 'NOT_CHECKED');
    assert.equal(missingKey.ran, false);
    assert.match(missingKey.message, /^No-Slop gate NOT CHECKED:/);
  });

  it('Control 4 (entitlement check unreachable): reports NOT_CHECKED without running gate', async () => {
    let calls = 0;
    const res = await evaluateNoSlopStopHook({
      entitlementCheck: async () => ({ entitled: false, checked: false, reason: 'licence service unreachable' }),
      runNoSlopDiff: async () => { calls += 1; return { exitCode: 0 }; },
    });
    assert.equal(calls, 0);
    assert.equal(res.status, 'NOT_CHECKED');
    assert.equal(res.allowStop, true);
    assert.equal(res.ran, false);
    assert.match(res.reason, /unreachable/);

    const defaultCheck = createDefaultEntitlementCheck({
      env: { GATETEST_API_KEY: 'gt_test_key_123456789' },
      fetch: async () => { throw new Error('ECONNREFUSED'); },
    });
    const probe = await defaultCheck();
    assert.equal(probe.entitled, false);
    assert.equal(probe.checked, false);
    assert.match(probe.reason, /could not be reached/);
  });

  it('Control 5 (entitled + runner crash/timeout/empty output): fails closed with NOT_CHECKED', async () => {
    const crashed = await evaluateNoSlopStopHook({
      entitlementCheck: async () => ({ entitled: true, checked: true }),
      runNoSlopDiff: async () => ({ exitCode: null, stdout: '', error: 'no-slop timed out after 5000ms' }),
    });
    assert.equal(crashed.status, 'NOT_CHECKED');
    assert.equal(crashed.allowStop, false);
    assert.equal(crashed.ran, true);
    assert.match(crashed.reason, /timed out/);

    const badJson = await evaluateNoSlopStopHook({
      entitlementCheck: async () => ({ entitled: true, checked: true }),
      runNoSlopDiff: async () => ({ exitCode: 0, stdout: '' }),
    });
    assert.equal(badJson.status, 'NOT_CHECKED');
    assert.equal(badJson.allowStop, false);
    assert.equal(badJson.ran, true);
  });

  it('Control 6 (CLI + git ref safety): rejects unsafe baseRef and real CLI reports NOT_CHECKED without key', () => {
    assert.throws(() => buildCliArgs({ baseRef: '--output=/tmp/evil' }), /unsafe git baseRef/);
    assert.deepEqual(parseArgs(['--project', '/tmp/x', '--base', 'main', '--json']), {
      projectRoot: '/tmp/x', baseRef: 'main', timeoutMs: null, json: true, hook: false, help: false,
    });
    const cleanEnv = { ...process.env };
    delete cleanEnv.GATETEST_API_KEY;
    const raw = execFileSync(process.execPath, [CLI_SCRIPT, '--project', ROOT, '--json'], {
      cwd: ROOT, env: cleanEnv, encoding: 'utf8', timeout: 15000,
    });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.status, 'NOT_CHECKED');
    assert.equal(parsed.allowStop, true);
    assert.equal(parsed.ran, false);
    assert.match(parsed.message, /^No-Slop gate NOT CHECKED:/);
  });
});
