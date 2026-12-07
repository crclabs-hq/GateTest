'use strict';

/**
 * GT-F.329 — CLI `--ai-referee` / `--no-ai-referee` flag wiring, end-to-end
 * subprocess fail-closed behaviour, and `doctor.js` BYOK posture controls.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'gatetest.js');
const { parseArgs } = require(path.join(ROOT, 'src', 'core', 'cli-args.js'));
const { runDoctor, recordAiReferee } = require(path.join(ROOT, 'src', 'core', 'doctor.js'));
const { applyRunnerAiReferee } = require(path.join(ROOT, 'src', 'core', 'runner-ai-referee.js'));

const BASE_ENV = {
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  HOME: process.env.HOME,
  GATETEST_NO_TELEMETRY: '1',
};

function runCli(projectDir, args, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN, '--project', projectDir, ...args], {
    env: { ...BASE_ENV, ...extraEnv },
    encoding: 'utf8',
    timeout: 45_000,
  });
}

function makeBrokenProject(extraFiles = {}) {
  const dir = makeTempDir('gt-f329-cli-');
  const files = {
    'package.json': '{"name":"gt-f329-fixture","version":"1.0.0"}\n',
    'src/broken.js': 'function broken( { return 1;\n',
    ...extraFiles,
  };
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

describe('GT-F.329: cli-args parsing for --ai-referee / --no-ai-referee', () => {
  it('parses --ai-referee and --no-ai-referee cleanly and flags typos/inline values', () => {
    const on = parseArgs(['--ai-referee']);
    assert.equal(on.aiReferee, true);
    assert.equal(on.noAiReferee, undefined);
    assert.equal(on.unknownArgs, undefined);

    const off = parseArgs(['--no-ai-referee']);
    assert.equal(off.noAiReferee, true);
    assert.equal(off.aiReferee, false);
    assert.equal(off.unknownArgs, undefined);

    const typo = parseArgs(['--ai-refereee']);
    assert.equal(typo.aiReferee, undefined);
    assert.equal(typo.unknownArgs.length, 1);
    assert.equal(typo.unknownArgs[0].arg, '--ai-refereee');
    assert.equal(typo.unknownArgs[0].suggestion, '--ai-referee');

    const badVal = parseArgs(['--ai-referee=true']);
    assert.equal(badVal.aiReferee, undefined);
    assert.equal(badVal.invalidValues.length, 1);
    assert.equal(badVal.invalidValues[0].arg, '--ai-referee');
  });

  it('fails closed when both --ai-referee and --no-ai-referee are passed in either order', () => {
    const firstOn = parseArgs(['--ai-referee', '--no-ai-referee']);
    assert.equal(firstOn.noAiReferee, true);
    assert.equal(firstOn.aiReferee, false);

    const firstOff = parseArgs(['--no-ai-referee', '--ai-referee']);
    assert.equal(firstOff.noAiReferee, true);
    assert.equal(firstOff.aiReferee, false);
  });
});

describe('GT-F.329: end-to-end CLI subprocess fail-closed controls', () => {
  it('control: default omits aiReferee; --ai-referee without BYOK key reports not_checked and stays BLOCKED', () => {
    const dir = makeBrokenProject();

    const defRun = runCli(dir, ['--module', 'syntax', '--no-enforce-standing', '--json', '--no-artifacts']);
    assert.equal(defRun.status, 1, defRun.stderr);
    const defDoc = JSON.parse(defRun.stdout);
    assert.equal(defDoc.gateStatus, 'BLOCKED');
    assert.equal(defDoc.aiReferee, undefined);

    // Even when ANTHROPIC_API_KEY is set, missing GATETEST_BYOK_API_KEY fails closed.
    const onRun = runCli(
      dir,
      ['--module', 'syntax', '--no-enforce-standing', '--ai-referee', '--json'],
      { ANTHROPIC_API_KEY: 'sk-ant-not-byok-key' },
    );
    assert.equal(onRun.status, 1, onRun.stderr);
    const onDoc = JSON.parse(onRun.stdout);
    assert.equal(onDoc.gateStatus, 'BLOCKED');
    assert.ok(onDoc.aiReferee, 'stdout JSON must carry aiReferee summary when opted in');
    assert.deepEqual(
      [onDoc.aiReferee.status, onDoc.aiReferee.reason, onDoc.aiReferee.source, onDoc.aiReferee.keySource],
      ['not_checked', 'no_byok_key', 'option', 'none'],
    );
    assert.ok(onDoc.aiReferee.blockingInput >= 1);
    assert.equal(onDoc.aiReferee.notRefereed, onDoc.aiReferee.blockingInput);

    // On-disk JSON report carries the identical summary.aiReferee record.
    const reportPath = path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json');
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.summary.aiReferee.status, 'not_checked');
    assert.equal(report.summary.aiReferee.reason, 'no_byok_key');
    assert.equal(report.summary.aiReferee.source, 'option');
  });

  it('control: --no-ai-referee overrides GATETEST_AI_REFEREE=1 and beats paired --ai-referee', () => {
    const dir = makeBrokenProject();

    const envOptOut = runCli(
      dir,
      ['--module', 'syntax', '--no-enforce-standing', '--no-ai-referee', '--json', '--no-artifacts'],
      { GATETEST_AI_REFEREE: '1' },
    );
    assert.equal(envOptOut.status, 1, envOptOut.stderr);
    const envOptOutDoc = JSON.parse(envOptOut.stdout);
    assert.equal(envOptOutDoc.gateStatus, 'BLOCKED');
    assert.equal(envOptOutDoc.aiReferee, undefined);

    const paired = runCli(
      dir,
      ['--module', 'syntax', '--no-enforce-standing', '--ai-referee', '--no-ai-referee', '--json', '--no-artifacts'],
      { GATETEST_AI_REFEREE: '1' },
    );
    assert.equal(paired.status, 1, paired.stderr);
    const pairedDoc = JSON.parse(paired.stdout);
    assert.equal(pairedDoc.gateStatus, 'BLOCKED');
    assert.equal(pairedDoc.aiReferee, undefined);

    const pairedRev = runCli(
      dir,
      ['--module', 'syntax', '--no-enforce-standing', '--no-ai-referee', '--ai-referee', '--json', '--no-artifacts'],
    );
    assert.equal(pairedRev.status, 1, pairedRev.stderr);
    const pairedRevDoc = JSON.parse(pairedRev.stdout);
    assert.equal(pairedRevDoc.gateStatus, 'BLOCKED');
    assert.equal(pairedRevDoc.aiReferee, undefined);
  });

  it('real third-party fixtures: --ai-referee --suite quick --json runs cleanly without crashing', () => {
    const realDirty = path.join(ROOT, 'tests', 'fixtures', 'real', 'iac');
    const dirtyRes = runCli(realDirty, ['--ai-referee', '--suite', 'quick', '--json', '--no-artifacts']);
    assert.ok(dirtyRes.status === 0 || dirtyRes.status === 1, `unexpected exit ${dirtyRes.status}: ${dirtyRes.stderr}`);
    const dirtyDoc = JSON.parse(dirtyRes.stdout);
    assert.ok(dirtyDoc.aiReferee, 'aiReferee summary present on real third-party fixture');
    assert.equal(dirtyDoc.aiReferee.source, 'option');
    assert.ok(
      ['not_checked', 'no_blocking_findings'].includes(dirtyDoc.aiReferee.status),
      `unexpected status: ${dirtyDoc.aiReferee.status}`,
    );
    if (dirtyDoc.aiReferee.blockingInput > 0) {
      assert.equal(dirtyDoc.aiReferee.status, 'not_checked');
      assert.equal(dirtyDoc.aiReferee.reason, 'no_byok_key');
    }

    const realClean = path.join(ROOT, 'tests', 'fixtures', 'real', 'ci', 'clean');
    const cleanRes = runCli(realClean, ['--ai-referee', '--suite', 'quick', '--json', '--no-artifacts']);
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    const cleanDoc = JSON.parse(cleanRes.stdout);
    assert.equal(cleanDoc.gateStatus, 'PASSED');
    assert.equal(cleanDoc.aiReferee.status, 'no_blocking_findings');
  });
});

describe('GT-F.329: doctor.js BYOK AI referee posture controls', () => {
  it('recordAiReferee control pair: silent by default; warn without BYOK key; ok with BYOK key; warn when offline', () => {
    const capture = (opts) => {
      const entries = [];
      recordAiReferee((kind, line, fix) => entries.push({ kind, line, fix }), opts);
      return entries;
    };

    // 1. Default off -> silent (zero warnings).
    assert.deepEqual(capture({ env: {} }), []);

    // 2. Opted in via env with no BYOK key -> fail-closed warn.
    const noKey = capture({ env: { GATETEST_AI_REFEREE: '1' } });
    assert.equal(noKey.length, 1);
    assert.equal(noKey[0].kind, 'warn');
    assert.match(noKey[0].line, /not_refereed/);
    assert.match(noKey[0].line, /BLOCKED/);
    assert.match(noKey[0].fix, /GATETEST_BYOK_API_KEY/);

    // 3. Opted in with only ANTHROPIC_API_KEY (not BYOK) -> still fail-closed warn.
    const wrongKey = capture({ env: { GATETEST_AI_REFEREE: '1', ANTHROPIC_API_KEY: 'sk-ant-server-only' } });
    assert.equal(wrongKey.length, 1);
    assert.equal(wrongKey[0].kind, 'warn');
    assert.match(wrongKey[0].fix, /ANTHROPIC_API_KEY alone is not used/);

    // 4. Opted in with GATETEST_BYOK_API_KEY -> ok (demote-only BYOK referee active).
    const withKey = capture({ env: { GATETEST_AI_REFEREE: '1', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test' } });
    assert.equal(withKey.length, 1);
    assert.equal(withKey[0].kind, 'ok');
    assert.match(withKey[0].line, /demote-only BYOK referee active/);

    // 5. Opted in + offline ('1', 'true', or opts.offline) -> fail-closed warn even when BYOK key is present.
    for (const opts of [
      { env: { GATETEST_AI_REFEREE: '1', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test', GATETEST_OFFLINE: '1' } },
      { env: { GATETEST_AI_REFEREE: '1', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test', GATETEST_OFFLINE: 'true' } },
      { offline: true, env: { GATETEST_AI_REFEREE: '1', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test' } },
    ]) {
      const offline = capture(opts);
      assert.equal(offline.length, 1);
      assert.equal(offline[0].kind, 'warn');
      assert.match(offline[0].line, /offline mode is active/);
      assert.match(offline[0].line, /not_refereed/);
    }

    // 5b. Negative control: GATETEST_OFFLINE=false is NOT offline -> active ok.
    const notOffline = capture({
      env: { GATETEST_AI_REFEREE: '1', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test', GATETEST_OFFLINE: 'false' },
    });
    assert.equal(notOffline.length, 1);
    assert.equal(notOffline[0].kind, 'ok');
    assert.match(notOffline[0].line, /demote-only BYOK referee active/);

    // 6. Explicit opt-out overrides env opt-in -> silent.
    assert.deepEqual(capture({ aiReferee: false, env: { GATETEST_AI_REFEREE: '1' } }), []);
  });

  it('runDoctor & CLI --doctor --doctor-quick surface config/env/flag posture cleanly', async () => {
    const dir = makeTempDir('gt-f329-doc-');
    fs.writeFileSync(path.join(dir, '.gatetest.json'), JSON.stringify({ gate: { aiReferee: true } }));

    const warnRes = await runDoctor({ projectRoot: dir, probeAnthropic: false, env: {} });
    const warnLine = warnRes.lines.find((l) => /ai-referee opted in/.test(l.line));
    assert.ok(warnLine, 'expected ai-referee warning line from .gatetest.json opt-in');
    assert.equal(warnLine.kind, 'warn');
    assert.match(warnLine.line, /\(config\)/);
    assert.match(warnLine.line, /not_refereed/);

    const okRes = await runDoctor({
      projectRoot: dir,
      probeAnthropic: false,
      env: { GATETEST_BYOK_API_KEY: 'sk-ant-byok-key' },
    });
    const okLine = okRes.lines.find((l) => /ai-referee opted in/.test(l.line));
    assert.ok(okLine, 'expected ai-referee ok line when BYOK key is set');
    assert.equal(okLine.kind, 'ok');
    assert.match(okLine.line, /demote-only BYOK referee active/);

    const cliWarn = runCli(dir, ['--doctor', '--doctor-quick']);
    assert.equal(cliWarn.status, 0, cliWarn.stdout);
    assert.match(cliWarn.stdout, /ai-referee opted in \(config\).*not_refereed/);

    const cliOptOut = runCli(dir, ['--doctor', '--doctor-quick', '--no-ai-referee']);
    assert.equal(cliOptOut.status, 0, cliOptOut.stdout);
    assert.doesNotMatch(cliOptOut.stdout, /ai-referee opted in/);
  });

  it('control pair: GATETEST_TRUST=untrusted withholds .gatetest.json opt-in in doctor while --ai-referee still opts in', async () => {
    const dir = makeTempDir('gt-f329-trust-');
    fs.writeFileSync(path.join(dir, '.gatetest.json'), JSON.stringify({ gate: { aiReferee: true } }));

    // Untrusted env must withhold committed config opt-in in runDoctor + CLI --doctor.
    const untrustedDoc = await runDoctor({
      projectRoot: dir,
      probeAnthropic: false,
      env: { GATETEST_TRUST: 'untrusted', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test' },
    });
    assert.equal(untrustedDoc.lines.find((l) => /ai-referee opted in/.test(l.line)), undefined);

    const cliUntrusted = runCli(
      dir,
      ['--doctor', '--doctor-quick'],
      { GATETEST_TRUST: 'untrusted', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test' },
    );
    assert.equal(cliUntrusted.status, 0, cliUntrusted.stdout);
    assert.doesNotMatch(cliUntrusted.stdout, /ai-referee opted in/);

    // Control: explicit CLI --ai-referee STILL opts in under GATETEST_TRUST=untrusted.
    const cliExplicit = runCli(
      dir,
      ['--doctor', '--doctor-quick', '--ai-referee'],
      { GATETEST_TRUST: 'untrusted', GATETEST_BYOK_API_KEY: 'sk-ant-byok-test' },
    );
    assert.equal(cliExplicit.status, 0, cliExplicit.stdout);
    assert.match(cliExplicit.stdout, /ai-referee opted in \(option\): demote-only BYOK referee active \(byok_env\)/);
  });

  it('control pair: GATETEST_OFFLINE=true fails closed (zero egress) in doctor & CLI scan while GATETEST_OFFLINE=false does not', async () => {
    const dir = makeBrokenProject();
    const offlineEnv = {
      GATETEST_OFFLINE: 'true',
      GATETEST_BYOK_API_KEY: 'sk-ant-test-123',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      HTTP_PROXY: 'http://127.0.0.1:9',
    };

    const docOffline = runCli(dir, ['--doctor', '--doctor-quick', '--ai-referee'], offlineEnv);
    assert.equal(docOffline.status, 0, docOffline.stdout);
    assert.match(docOffline.stdout, /ai-referee opted in \(option\).*offline mode is active.*not_refereed/);
    assert.doesNotMatch(docOffline.stdout, /demote-only BYOK referee active/);

    const scanOffline = runCli(
      dir,
      ['--module', 'syntax', '--no-enforce-standing', '--ai-referee', '--json', '--no-artifacts'],
      offlineEnv,
    );
    assert.equal(scanOffline.status, 1, scanOffline.stderr);
    const scanDoc = JSON.parse(scanOffline.stdout);
    assert.equal(scanDoc.gateStatus, 'BLOCKED');
    assert.deepEqual(
      [scanDoc.aiReferee.status, scanDoc.aiReferee.reason, scanDoc.aiReferee.keySource],
      ['not_checked', 'offline', 'none'],
    );

    // Direct runner-ai-referee control: GATETEST_OFFLINE=true -> offline; GATETEST_OFFLINE=false -> NOT offline.
    const mkRes = () => [{ module: 'syntax', checks: [{ name: 'parse-error', passed: false, severity: 'error', file: 'src/broken.js', line: 1 }] }];
    const offSummary = await applyRunnerAiReferee(mkRes(), {
      options: { aiReferee: { enabled: true, env: { GATETEST_OFFLINE: 'true', GATETEST_BYOK_API_KEY: 'sk-ant-test-123' } } },
    });
    assert.deepEqual([offSummary.status, offSummary.reason, offSummary.keySource], ['not_checked', 'offline', 'none']);

    const onlineNoKey = await applyRunnerAiReferee(mkRes(), {
      options: { aiReferee: { enabled: true, env: { GATETEST_OFFLINE: 'false' } } },
    });
    assert.deepEqual([onlineNoKey.status, onlineNoKey.reason, onlineNoKey.keySource], ['not_checked', 'no_byok_key', 'none']);
  });
});
