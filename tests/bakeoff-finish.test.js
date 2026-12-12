'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'bakeoff-finish.mjs');

let opengrepSpawn;
let markZeroCoverage;
let stampCommands;
let validateScoreboardShape;

before(async () => {
  ({ opengrepSpawn, markZeroCoverage, stampCommands, validateScoreboardShape } =
    await import(pathToFileURL(SCRIPT).href));
});

function recorder() {
  const calls = [];
  const result = { status: 0, stdout: '{}' };
  const impl = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return result;
  };
  return { calls, result, impl };
}

describe('opengrepSpawn', () => {
  it('swaps the config for the local rules file and drops unsupported flags', () => {
    const { calls, result, impl } = recorder();
    const opts = { cwd: '/repo' };
    const args = ['scan', '--config', 'p/default', '--metrics=off', '--disable-version-check', '--json', '--quiet', '/repo'];

    const returned = opengrepSpawn('/rules/default.yaml', impl)('/tools/bin/opengrep', args, opts);

    assert.equal(returned, result);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, '/tools/bin/opengrep');
    assert.deepEqual(calls[0].args, ['scan', '--config', '/rules/default.yaml', '--json', '--quiet', '/repo']);
    assert.equal(calls[0].opts, opts);
    assert.ok(args.includes('p/default'), 'input args must not be mutated');
  });

  it('passes other tools through untouched', () => {
    const { calls, impl } = recorder();
    const args = ['scan', '--config', 'p/default', '--metrics=off', '--disable-version-check'];

    opengrepSpawn('/rules/default.yaml', impl)('semgrep', args, {});

    assert.equal(calls[0].args, args);
  });
});

describe('stampCommands', () => {
  it('stamps the measuring command on each known tool', () => {
    const names = ['gatetest', 'semgrep', 'opengrep', 'bandit', 'gosec'];
    const sb = stampCommands({ tools: names.map((tool) => ({ tool, status: 'CHECKED' })) });

    assert.match(sb.tools[0].command, /runSovereignGate/);
    assert.match(sb.tools[1].command, /^semgrep scan /);
    assert.match(sb.tools[2].command, /^opengrep scan /);
    assert.match(sb.tools[3].command, /^bandit -r /);
    assert.match(sb.tools[4].command, /^gosec /);
  });

  it('labels an unknown tool as unsupported', () => {
    const sb = stampCommands({ tools: [{ tool: 'mystery', status: 'CHECKED' }] });
    assert.equal(sb.tools[0].command, 'unsupported tool: mystery');
  });

  it('adds the rate basis for a zero rate but not for a missing one', () => {
    const sb = stampCommands({
      tools: [
        { tool: 'semgrep', status: 'CHECKED', blockingFalsePositiveRate: 0 },
        { tool: 'bandit', status: 'CHECKED', blockingFalsePositiveRate: null },
        { tool: 'gosec', status: 'CHECKED' },
      ],
    });

    assert.match(sb.tools[0].blockingFalsePositiveRateBasis, /repo-block rate/);
    assert.equal('blockingFalsePositiveRateBasis' in sb.tools[1], false);
    assert.equal('blockingFalsePositiveRateBasis' in sb.tools[2], false);
  });

  it('fills blank reasons and keeps existing ones', () => {
    const sb = stampCommands({
      tools: [
        { tool: 'semgrep', status: 'NOT_CHECKED', reason: '   ' },
        { tool: 'bandit', status: 'NOT_CHECKED', reason: 'bandit not on PATH' },
        {
          tool: 'gatetest',
          status: 'CHECKED',
          perRepo: [
            { repo: 'a', status: 'NOT_CHECKED', notCheckedCount: 3 },
            { repo: 'b', status: 'NOT_CHECKED', reason: 'timed out' },
            { repo: 'c', status: 'CHECKED' },
          ],
        },
      ],
    });

    assert.equal(sb.tools[0].reason, 'no reason recorded');
    assert.equal(sb.tools[1].reason, 'bandit not on PATH');
    const [a, b, c] = sb.tools[2].perRepo;
    assert.match(a.reason, /3 file\(s\) could not be analysed/);
    assert.equal(b.reason, 'timed out');
    assert.equal(c.reason, undefined);
  });
});

describe('validateScoreboardShape', () => {
  it('accepts a well formed scoreboard', () => {
    const problems = validateScoreboardShape({
      tools: [
        { tool: 'gatetest', status: 'CHECKED', command: 'run' },
        { tool: 'gosec', status: 'NOT_CHECKED', command: 'gosec', reason: 'not installed' },
      ],
    });
    assert.deepEqual(problems, []);
  });

  it('reports every kind of shape problem', () => {
    const problems = validateScoreboardShape({
      tools: [
        { tool: 'a', status: 'CHECKED', command: ' ' },
        { tool: 'b', status: 'NOT_CHECKED' },
        { tool: 'c', status: 'PASSED' },
        { tool: 'd', status: 'CHECKED', command: 'run', perRepo: [{ repo: 'r1', status: 'NOT_CHECKED', reason: '' }] },
      ],
    });

    assert.deepEqual(problems, [
      'a: CHECKED without command',
      'b: NOT_CHECKED without reason',
      'b: NOT_CHECKED without attempted command',
      'c: status must be CHECKED or NOT_CHECKED (got PASSED)',
      'd/r1: NOT_CHECKED without reason',
    ]);
  });

  it('treats a scoreboard with no tools list as having no row problems', () => {
    assert.deepEqual(validateScoreboardShape({}), []);
  });
});

describe('markZeroCoverage', () => {
  const emptyRepo = (repo) => ({
    repo,
    status: 'CHECKED',
    verdict: 'PASSED',
    filesScanned: 0,
    findings: [],
  });

  it('leaves gatetest rows and NOT_CHECKED tools unchanged', () => {
    const gatetest = { tool: 'gatetest', status: 'CHECKED', perRepo: [emptyRepo('a')] };
    const missing = { tool: 'gosec', status: 'NOT_CHECKED', reason: 'not installed', perRepo: [] };

    const sb = markZeroCoverage({ tools: [gatetest, missing] });

    assert.equal(sb.tools[0], gatetest);
    assert.equal(sb.tools[0].perRepo[0].verdict, 'PASSED');
    assert.equal(sb.tools[1], missing);
  });

  it('turns a comparator that analysed no files anywhere into NOT_CHECKED', () => {
    const sb = markZeroCoverage({
      tools: [{ tool: 'bandit', status: 'CHECKED', version: '1.0.0', perRepo: [emptyRepo('a'), emptyRepo('b')] }],
    });

    assert.equal(sb.tools[0].status, 'NOT_CHECKED');
    assert.match(sb.tools[0].reason, /bandit analysed 0 files in all 2 corpus repositories/);
  });
});

describe('bakeoff-finish CLI', () => {
  it('fails when --repos-dir is missing', () => {
    const res = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', timeout: 30000 });

    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /--repos-dir is required/);
  });
});
