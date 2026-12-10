const { describe, test, expect, beforeEach, afterEach, spyOn, mock } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { GateTest } = require('../index');
const verdictCache = require('../core/verdict-cache');
const { version } = require('../../package.json');

const ENV_KEYS = ['GATETEST_VERDICT_CACHE', 'GATETEST_ADMIN'];

let root;
let savedEnv;
let savedExitCode;
let buildKey;
let lookup;
let store;
let stderr;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-vc-'));
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  savedExitCode = process.exitCode;
  buildKey = spyOn(verdictCache, 'buildKey').mockReturnValue('key-1');
  lookup = spyOn(verdictCache, 'lookup').mockReturnValue(null);
  store = spyOn(verdictCache, 'store').mockImplementation(() => {});
  stderr = spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  mock.restore();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  process.exitCode = savedExitCode || 0;
  fs.rmSync(root, { recursive: true, force: true });
});

function makeGate(options = { verdictCache: true }, summary = { gateStatus: 'PASSED' }) {
  const gate = new GateTest(root, options);
  const uncached = spyOn(gate, '_runUncached').mockResolvedValue(summary);
  return { gate, uncached, summary };
}

function cachedHit(gateStatus) {
  return { gateStatus, cached: { originalScanAt: '2026-01-02T03:04:05.000Z' } };
}

function blockOnFailure(gate, value) {
  spyOn(gate.config, 'get').mockImplementation((key) => (key === 'gate.blockOnFailure' ? value : undefined));
}

describe('GateTest verdict cache: when it applies', () => {
  test('is off by default', async () => {
    const { gate, uncached, summary } = makeGate({});

    const result = await gate.runModules(['a'], { suite: 'quick' });

    expect(result).toBe(summary);
    expect(uncached).toHaveBeenCalledTimes(1);
    expect(buildKey).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  test('can be enabled through GATETEST_VERDICT_CACHE=1', async () => {
    process.env.GATETEST_VERDICT_CACHE = '1';
    const { gate, summary } = makeGate({});

    await gate.runModules(['a'], { suite: 'quick' });

    expect(lookup).toHaveBeenCalledWith(gate.projectRoot, 'key-1', version);
    expect(store).toHaveBeenCalledWith(gate.projectRoot, 'key-1', version, summary);
  });

  test('is never used on hosted runs', async () => {
    process.env.GATETEST_VERDICT_CACHE = '1';
    const { gate, uncached } = makeGate({ verdictCache: true, hosted: true });

    await gate.runModules(['a'], { suite: 'quick' });

    expect(uncached).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });

  test('is not used for a run without a suite', async () => {
    const { gate, uncached } = makeGate();

    await gate.runModules(['a']);

    expect(uncached).toHaveBeenCalledTimes(1);
    expect(buildKey).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  });
});

describe('GateTest verdict cache: key inputs', () => {
  test('includes the root, version, suite, modules and selection options', async () => {
    const { gate } = makeGate();
    spyOn(gate.config, 'getSuite').mockReturnValue(['a', 'b']);
    spyOn(gate.config, 'getSuiteDeferrals').mockReturnValue([]);
    spyOn(gate.config, 'getModuleConfig').mockReturnValue({});

    await gate.runSuite('quick', {
      changedFiles: ['x.js'],
      diffBase: 'main',
      maxModules: 5,
      skipModules: ['b'],
    });

    const input = buildKey.mock.calls[0][0];
    expect(input.projectRoot).toBe(gate.projectRoot);
    expect(input.engineVersion).toBe(version);
    expect(input.suite).toBe('quick');
    expect(input.config.config).toBe(gate.config.config);
    expect(input.config.modules).toEqual(['a']);
    expect(input.config.admin).toBe(false);
    expect(input.config.opts).toEqual({
      changedFiles: ['x.js'],
      diffBase: 'main',
      maxModules: 5,
      skip: ['b'],
    });
  });

  test('records admin mode in the key input', async () => {
    process.env.GATETEST_ADMIN = '1';
    const { gate } = makeGate();

    await gate.runModules(['a'], { suite: 'quick' });

    expect(buildKey.mock.calls[0][0].config.admin).toBe(true);
  });
});

describe('GateTest verdict cache: hits and misses', () => {
  test('returns a hit without scanning or storing again', async () => {
    const hit = cachedHit('PASSED');
    lookup.mockReturnValue(hit);
    const { gate, uncached } = makeGate();

    const result = await gate.runModules(['a'], { suite: 'quick' });

    expect(result).toBe(hit);
    expect(uncached).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledTimes(1);
    expect(stderr.mock.calls[0][0]).toContain('2026-01-02T03:04:05.000Z');
  });

  test('prints no cache notice in silent mode', async () => {
    lookup.mockReturnValue(cachedHit('PASSED'));
    const { gate } = makeGate({ verdictCache: true, silent: true });

    await gate.runModules(['a'], { suite: 'quick' });

    expect(stderr).not.toHaveBeenCalled();
  });

  test('a cached BLOCKED verdict still fails the process', async () => {
    process.exitCode = 0;
    lookup.mockReturnValue(cachedHit('BLOCKED'));
    const { gate } = makeGate({ verdictCache: true, silent: true });
    blockOnFailure(gate, true);

    await gate.runModules(['a'], { suite: 'quick' });

    expect(process.exitCode).toBe(1);
  });

  test('a cached BLOCKED verdict respects blockOnFailure=false', async () => {
    process.exitCode = 0;
    lookup.mockReturnValue(cachedHit('BLOCKED'));
    const { gate } = makeGate({ verdictCache: true, silent: true });
    blockOnFailure(gate, false);

    await gate.runModules(['a'], { suite: 'quick' });

    expect(process.exitCode).toBe(0);
  });

  test('scans and stores the summary on a miss', async () => {
    const { gate, uncached, summary } = makeGate();

    const result = await gate.runModules(['a'], { suite: 'quick' });

    expect(result).toBe(summary);
    expect(uncached).toHaveBeenCalledTimes(1);
    expect(store).toHaveBeenCalledWith(gate.projectRoot, 'key-1', version, summary);
  });

  test('does not store the result of an interrupted run', async () => {
    const { gate, uncached, summary } = makeGate();
    uncached.mockImplementation(async () => {
      gate.interrupt('SIGINT');
      return summary;
    });

    const result = await gate.runModules(['a'], { suite: 'quick' });

    expect(result).toBe(summary);
    expect(gate.interruptedBy()).toBe('SIGINT');
    expect(store).not.toHaveBeenCalled();
  });
});
