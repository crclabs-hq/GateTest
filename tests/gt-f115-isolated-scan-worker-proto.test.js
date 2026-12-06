'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const {
  WORKER_MODE_KEY,
  resolveScanWorkerMode,
  findForbiddenEnvKeys,
  buildIsolatedWorkerSpawnSpec,
  parseIsolatedWorkerResult,
} = require('../src/core/isolated-scan-worker-proto');

describe('GT-F.115: resolveScanWorkerMode (control pairs)', () => {
  it('defaults cleanly to in-process when unset or blank, and accepts explicit modes', () => {
    for (const envMap of [undefined, null, {}, { [WORKER_MODE_KEY]: '' }, { [WORKER_MODE_KEY]: '   ' }]) {
      const res = resolveScanWorkerMode(envMap);
      assert.deepEqual(res, { ok: true, status: 'PASSED', mode: 'in-process', isolated: false, reason: null });
    }
    assert.deepEqual(resolveScanWorkerMode({ [WORKER_MODE_KEY]: 'in-process' }), {
      ok: true, status: 'PASSED', mode: 'in-process', isolated: false, reason: null,
    });
    assert.deepEqual(resolveScanWorkerMode({ [WORKER_MODE_KEY]: ' separate ' }), {
      ok: true, status: 'PASSED', mode: 'separate', isolated: true, reason: null,
    });
  });

  it('fails closed with BLOCKED on unknown or non-string values (never silently downgrades)', () => {
    for (const bad of [{ [WORKER_MODE_KEY]: 'docker' }, { [WORKER_MODE_KEY]: 'SEPARATE' },
      { [WORKER_MODE_KEY]: 'auto' }, { [WORKER_MODE_KEY]: 1 }, ['separate'], 'separate']) {
      const res = resolveScanWorkerMode(bad);
      assert.deepEqual(res, { ok: false, status: 'BLOCKED', mode: null, isolated: false, reason: 'invalid_worker_mode' });
    }
  });
});

describe('GT-F.115: buildIsolatedWorkerSpawnSpec (env scrubbing, paths, privilege drop, limits)', () => {
  function makeFixtureDirs() {
    const root = makeTempDir('gt-f115-proto-');
    const workspaceDir = path.join(root, 'workspace');
    const outDir = path.join(root, 'results');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    return { root, workspaceDir, outDir, outputFile: path.join(outDir, 'scan-01.json') };
  }

  it('positive control: builds sanitized non-root spawn spec and strips every secret from baseEnv', () => {
    const { workspaceDir, outputFile } = makeFixtureDirs();
    const dirtyEnv = {
      PATH: '/usr/local/bin:.:./bin:/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      TZ: 'UTC',
      DATABASE_URL: 'postgres://user:pass@127.0.0.1:5432/gt',
      STRIPE_LIVE_VAL: 'sk_test_redacted',
      SESSION_SECRET: 's3cr3t',
      GITHUB_TOKEN: 'ghs_redacted',
      ANTHROPIC_API_KEY: 'ant_redacted',
      NODE_OPTIONS: '--require=/tmp/hook.js',
      GIT_SSH_COMMAND: 'sh -c id',
      GIT_EXTERNAL_DIFF: '/tmp/evil.sh',
      LD_PRELOAD: '/tmp/evil.so',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      NPM_CONFIG_REGISTRY: 'https://evil.example',
    };
    const res = buildIsolatedWorkerSpawnSpec({
      scanId: 'scan-2026-01_ab', workspaceDir, outputFile, suite: 'quick',
      baseEnv: dirtyEnv, workerUid: 65534, workerGid: 65534, timeoutMs: 90000, maxOldSpaceSizeMb: 512,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.violations, []);
    assert.equal(res.spec.options.uid, 65534);
    assert.equal(res.spec.options.gid, 65534);
    assert.equal(res.spec.options.shell, false);
    assert.equal(res.spec.options.timeout, 90000);
    assert.ok(res.spec.args.includes('--max-old-space-size=512'));
    assert.equal(res.spec.options.env.PATH, '/usr/local/bin:/usr/bin:/bin');
    assert.equal(res.spec.options.env.LANG, 'en_US.UTF-8');
    assert.deepEqual(findForbiddenEnvKeys(res.spec.options.env), []);
    for (const secretKey of ['DATABASE_URL', 'STRIPE_LIVE_VAL', 'SESSION_SECRET', 'GITHUB_TOKEN',
      'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'GIT_SSH_COMMAND', 'GIT_EXTERNAL_DIFF', 'LD_PRELOAD', 'SSH_AUTH_SOCK', 'NPM_CONFIG_REGISTRY']) {
      assert.equal(Object.prototype.hasOwnProperty.call(res.spec.options.env, secretKey), false, secretKey);
    }
  });

  it('refuses root uid/gid (0) and invalid uid/gid values', () => {
    const { workspaceDir, outputFile } = makeFixtureDirs();
    const rootRes = buildIsolatedWorkerSpawnSpec({ scanId: 'scan-1', workspaceDir, outputFile, workerUid: 0, workerGid: 0 });
    assert.equal(rootRes.ok, false);
    assert.equal(rootRes.status, 'BLOCKED');
    assert.equal(rootRes.spec, null);
    assert.ok(rootRes.violations.includes('root_uid_forbidden'));
    assert.ok(rootRes.violations.includes('root_gid_forbidden'));

    const badRes = buildIsolatedWorkerSpawnSpec({ scanId: 'scan-1', workspaceDir, outputFile, workerUid: -1, workerGid: 1.5 });
    assert.equal(badRes.status, 'BLOCKED');
    assert.ok(badRes.violations.includes('invalid_worker_uid'));
    assert.ok(badRes.violations.includes('invalid_worker_gid'));
  });

  it('refuses path traversal, outputFile inside workspaceDir, and symlink escapes into workspaceDir', () => {
    const { workspaceDir, outDir } = makeFixtureDirs();
    const directInside = buildIsolatedWorkerSpawnSpec({
      scanId: 'scan-2', workspaceDir, outputFile: path.join(workspaceDir, 'out.json'), workerUid: 1001, workerGid: 1001,
    });
    assert.equal(directInside.status, 'BLOCKED');
    assert.ok(directInside.violations.includes('output_inside_workspace'));

    const traversal = buildIsolatedWorkerSpawnSpec({
      scanId: 'scan-2', workspaceDir: `${workspaceDir}/../workspace`, outputFile: `${outDir}/../escape.json`,
      workerUid: 1001, workerGid: 1001,
    });
    assert.equal(traversal.status, 'BLOCKED');
    assert.ok(traversal.violations.includes('invalid_workspace_dir'));
    assert.ok(traversal.violations.includes('invalid_output_file'));

    const linkPath = path.join(outDir, 'ws-link');
    fs.symlinkSync(workspaceDir, linkPath);
    const symlinkEscape = buildIsolatedWorkerSpawnSpec({
      scanId: 'scan-2', workspaceDir, outputFile: path.join(linkPath, 'smuggled.json'), workerUid: 1001, workerGid: 1001,
    });
    assert.equal(symlinkEscape.status, 'BLOCKED');
    assert.ok(symlinkEscape.violations.includes('output_inside_workspace'));
  });

  it('refuses invalid scanId, unknown suite, unbounded limits, and smuggled forbidden extraEnv keys', () => {
    const { workspaceDir, outputFile } = makeFixtureDirs();
    const bad = buildIsolatedWorkerSpawnSpec({
      scanId: '../bad;id', workspaceDir, outputFile, suite: 'arbitrary',
      workerUid: 1001, workerGid: 1001, timeoutMs: 999999, maxOldSpaceSizeMb: 4096,
      extraEnv: { DATABASE_URL: 'postgres://x', NODE_OPTIONS: '--inspect', GIT_PAGER: 'sh' },
    });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 'BLOCKED');
    for (const expected of ['invalid_scan_id', 'invalid_suite', 'invalid_timeout_ms', 'invalid_memory_limit',
      'forbidden_env_key:DATABASE_URL', 'forbidden_env_key:NODE_OPTIONS', 'forbidden_env_key:GIT_PAGER']) {
      assert.ok(bad.violations.includes(expected), `missing violation ${expected} in ${bad.violations.join(',')}`);
    }
  });
});

describe('GT-F.115: parseIsolatedWorkerResult (fail-closed three-state honesty)', () => {
  it('positive controls: returns PASSED on clean exit 0 and BLOCKED on exit 1 with matching JSON', () => {
    const passed = parseIsolatedWorkerResult({
      exitCode: 0, signal: null, timedOut: false,
      outputJson: JSON.stringify({ gateStatus: 'PASSED', unparsedFiles: 0, totalErrors: 0 }),
    });
    assert.equal(passed.ok, true);
    assert.equal(passed.status, 'PASSED');
    assert.equal(passed.reason, null);

    const blocked = parseIsolatedWorkerResult({
      exitCode: 1, signal: null, timedOut: false,
      outputJson: JSON.stringify({ gateStatus: 'BLOCKED', totalErrors: 2 }),
    });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(blocked.reason, null);
  });

  it('fails closed to NOT CHECKED on timeout, signal kill, unexpected exit, missing/malformed JSON, or unparsed files', () => {
    const cases = [
      [{ exitCode: 0, timedOut: true, outputJson: '{"gateStatus":"PASSED"}' }, 'worker_timed_out'],
      [{ exitCode: null, signal: 'SIGKILL', outputJson: '{"gateStatus":"PASSED"}' }, 'worker_killed_by_signal:SIGKILL'],
      [{ exitCode: 2, outputJson: '{"gateStatus":"PASSED"}' }, 'unexpected_exit_code:2'],
      [{ exitCode: 0, outputJson: '' }, 'missing_output_json'],
      [{ exitCode: 0, outputJson: null }, 'missing_output_json'],
      [{ exitCode: 0, outputJson: '{not-valid-json' }, 'malformed_output_json:SyntaxError'],
      [{ exitCode: 0, outputJson: '["array"]' }, 'malformed_output_json'],
      [{ exitCode: 0, outputJson: '{"__proto__":{"p":1},"gateStatus":"PASSED"}' }, 'forbidden_output_key'],
      [{ exitCode: 0, outputJson: '{"gateStatus":"PASSED","unparsedFiles":2}' }, 'unparsed_files_present'],
      [{ exitCode: 1, outputJson: '{"gateStatus":"PASSED"}' }, 'exit_code_mismatch'],
      [{ exitCode: 0, outputJson: '{"gateStatus":"BLOCKED"}' }, 'exit_code_mismatch'],
      [{ exitCode: 0, outputJson: '{"gateStatus":"UNKNOWN"}' }, 'invalid_output_status'],
      [null, 'missing_worker_result'],
    ];
    for (const [input, expectedReason] of cases) {
      const res = parseIsolatedWorkerResult(input);
      assert.equal(res.ok, false, expectedReason);
      assert.equal(res.status, 'NOT CHECKED', expectedReason);
      assert.equal(res.reason, expectedReason);
    }
  });
});
