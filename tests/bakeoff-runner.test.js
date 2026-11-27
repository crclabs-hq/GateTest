'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const RUNNER_URL = pathToFileURL(path.join(ROOT, 'benchmarks', 'bakeoff-runner.mjs')).href;
const SCOREBOARD_PATH = path.join(ROOT, 'artifacts', 'bakeoff-scoreboard.json');

const tempDirs = [];
function makeFixtureDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('blinded competitor bake-off harness (benchmarks/bakeoff-runner.mjs)', () => {
  it('missing external binary reports status NOT_CHECKED without throwing or faking a pass', async () => {
    const mod = await import(RUNNER_URL);
    const missingProbe = mod.probeBinary('nonexistent-comparator-xyz-9999');
    assert.equal(missingProbe.available, false);
    assert.equal(missingProbe.reason, 'binary not installed on host');

    const root = makeFixtureDir('gt-bakeoff-missing-');
    fs.mkdirSync(path.join(root, 'clean-app'), { recursive: true });
    fs.writeFileSync(path.join(root, 'clean-app', 'index.js'), 'const ok = 1 + 1;\nmodule.exports = ok;\n');

    const board = mod.runBakeoff({
      reposDir: root,
      repos: [{ name: 'clean-app', category: 'clean-control', language: 'js' }],
      tools: ['gatetest', 'opengrep', 'bandit', 'gosec'],
      probeImpl: (tool) => (tool === 'gatetest'
        ? { available: true, bin: 'gatetest', version: 'test' }
        : { available: false, bin: null, version: null, reason: 'binary not installed on host' }),
    });

    const byTool = Object.fromEntries(board.tools.map((t) => [t.tool, t]));
    assert.equal(byTool.gatetest.status, 'CHECKED');
    for (const missing of ['opengrep', 'bandit', 'gosec']) {
      assert.equal(byTool[missing].status, 'NOT_CHECKED');
      assert.equal(byTool[missing].reason, 'binary not installed on host');
      assert.equal(byTool[missing].reposChecked, 0);
      assert.equal(byTool[missing].cleanControlFpCount, null);
      assert.equal(byTool[missing].vulnerableRepoCatches, null);
    }
  });

  it('GateTest adapter scores 0 FPs on isolated clean fixture and catches real vuln on vulnerable fixture', async () => {
    const mod = await import(RUNNER_URL);
    const root = makeFixtureDir('gt-bakeoff-fixtures-');

    const cleanDir = path.join(root, 'clean-js');
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.writeFileSync(path.join(cleanDir, 'safe.js'), [
      'function greet(name) {',
      '  const clean = String(name || "world").replace(/[^a-z0-9]/gi, "");',
      '  return `hello ${clean}`;',
      '}',
      'module.exports = { greet };',
      '',
    ].join('\n'));

    const vulnDir = path.join(root, 'vuln-js');
    fs.mkdirSync(vulnDir, { recursive: true });
    fs.writeFileSync(path.join(vulnDir, 'handler.js'), [
      'function handle(req, res) {',
      '  const expr = req.query.expr;',
      '  return res.send(eval(expr));',
      '}',
      'module.exports = { handle };',
      '',
    ].join('\n'));

    const board = mod.runBakeoff({
      reposDir: root,
      repos: [
        { name: 'clean-js', category: 'clean-control', language: 'js' },
        { name: 'vuln-js', category: 'vulnerable-benchmark', language: 'js' },
      ],
      tools: ['gatetest'],
    });

    assert.equal(board.tools.length, 1);
    const gt = board.tools[0];
    assert.equal(gt.status, 'CHECKED');
    assert.equal(gt.cleanControlFpCount, 0);
    assert.equal(gt.cleanControlFindings, 0);
    assert.equal(gt.blockingFalsePositiveRate, 0);
    assert.ok(gt.vulnerableRepoCatches >= 1, `expected >= 1 vulnerable catch, got ${gt.vulnerableRepoCatches}`);
    assert.equal(gt.vulnerableReposBlocked, 1);
    assert.equal(gt.zeroEgressEnforced, true);
    assert.equal(gt.explicitNotCheckedHonesty, true);
    assert.equal(gt.totalCrashes, 0);
    assert.ok(gt.wallClockMs >= 0);

    const md = mod.formatMarkdownScoreboard(board);
    assert.match(md, /\| gatetest \(/);
    assert.match(md, /CHECKED \(2\/2\)/);
  });

  it('aggregator computes cleanControlFpCount, vulnerableRepoCatches, wallClockMs and rejects leaked host paths', async () => {
    const mod = await import(RUNNER_URL);
    const agg = mod.aggregateToolMetrics(
      'semgrep',
      { available: true, bin: 'semgrep', version: '1.0.0' },
      [
        {
          repo: 'express', category: 'clean-control', language: 'js', status: 'CHECKED',
          wallClockMs: 1200, filesScanned: 100, phpFilesScanned: 0,
          blockingFindings: 2, advisoryFindings: 5, totalFindings: 7, notCheckedCount: 0, crashes: 0,
        },
        {
          repo: 'flask', category: 'clean-control', language: 'python', status: 'CHECKED',
          wallClockMs: 800, filesScanned: 50, phpFilesScanned: 0,
          blockingFindings: 0, advisoryFindings: 1, totalFindings: 1, notCheckedCount: 0, crashes: 0,
        },
        {
          repo: 'nodegoat', category: 'vulnerable-benchmark', language: 'js', status: 'CHECKED',
          wallClockMs: 650, filesScanned: 40, phpFilesScanned: 0,
          blockingFindings: 7, advisoryFindings: 3, totalFindings: 10, notCheckedCount: 0, crashes: 0,
        },
        {
          repo: 'woocommerce', category: 'wordpress-megaplugin', language: 'php', status: 'CHECKED',
          wallClockMs: 4100, filesScanned: 3000, phpFilesScanned: 2900,
          blockingFindings: 1, advisoryFindings: 2, totalFindings: 3, notCheckedCount: 0, crashes: 2,
        },
      ],
      { semgrepConfig: 'p/default' },
    );

    assert.equal(agg.cleanControlFpCount, 2);
    assert.equal(agg.cleanControlFindings, 8);
    assert.equal(agg.blockingFalsePositiveRate, 0.5);
    assert.equal(agg.vulnerableRepoCatches, 7);
    assert.equal(agg.vulnerableReposBlocked, 1);
    assert.equal(agg.wordpressPhpFilesScanned, 2900);
    assert.equal(agg.wordpressCrashes, 2);
    assert.equal(agg.wordpressFindings, 3);
    assert.equal(agg.wallClockMs, 6750);
    assert.equal(agg.zeroEgressEnforced, false);
    assert.equal(agg.explicitNotCheckedHonesty, false);

    assert.equal(mod.assertNoHostPathLeaks(agg), true);
    assert.throws(() => mod.assertNoHostPathLeaks({ note: '/tmp/gt-pilot-repos/express' }), /Host path leak/);
    assert.throws(() => mod.assertNoHostPathLeaks({ note: '/Users/dev/secret' }), /Host path leak/);
    assert.throws(() => mod.assertNoHostPathLeaks({ note: '/home/ci/repo' }), /Host path leak/);
  });

  it('validates committed artifacts/bakeoff-scoreboard.json schema and zero host path leaks', async () => {
    const mod = await import(RUNNER_URL);
    const raw = fs.readFileSync(SCOREBOARD_PATH, 'utf8');
    assert.equal(mod.assertNoHostPathLeaks(raw), true);

    const data = JSON.parse(raw);
    assert.equal(data.schemaVersion, 1);
    assert.equal(data.dryRun, false);
    assert.ok(typeof data.generatedAt === 'string' && !Number.isNaN(Date.parse(data.generatedAt)));
    assert.ok(Array.isArray(data.repos) && data.repos.length === 8);
    assert.ok(Array.isArray(data.tools) && data.tools.length === 5);

    const gt = data.tools.find((t) => t.tool === 'gatetest');
    assert.ok(gt, 'gatetest entry must exist');
    assert.equal(gt.status, 'CHECKED');
    assert.equal(gt.reposChecked, 8);
    assert.equal(gt.cleanControlFpCount, 0);
    assert.equal(gt.blockingFalsePositiveRate, 0);
    assert.ok(gt.vulnerableRepoCatches >= 9, `expected >= 9 vulnerable catches, got ${gt.vulnerableRepoCatches}`);
    assert.equal(gt.wordpressCrashes, 0);
    assert.equal(gt.zeroEgressEnforced, true);
    assert.equal(gt.explicitNotCheckedHonesty, true);

    for (const tool of data.tools) {
      assert.ok(tool.status === 'CHECKED' || tool.status === 'NOT_CHECKED');
      if (tool.status === 'NOT_CHECKED') {
        assert.ok(typeof tool.reason === 'string' && tool.reason.length > 0);
      }
    }
  });
});
