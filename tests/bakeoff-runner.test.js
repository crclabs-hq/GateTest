'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir.js');

const ROOT = path.resolve(__dirname, '..');
const RUNNER_URL = pathToFileURL(path.join(ROOT, 'benchmarks', 'bakeoff-runner.mjs')).href;
const GO_TRACK_URL = pathToFileURL(path.join(ROOT, 'benchmarks', 'bakeoff-go-track.mjs')).href;
const SCOREBOARD_PATH = path.join(ROOT, 'artifacts', 'bakeoff-scoreboard.json');

const tempDirs = [];
function makeFixtureDir(prefix) {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    removeTempDir(dir);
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
    // Phase 1 honest verdicts: the sovereign gate blocks only on measured ledger standing and the
    // shipped ledger has no proven rule, so the planted vulnerability is a reported ADVISORY finding,
    // not a block. The bake-off must not count an advisory finding as a blocking catch.
    assert.equal(gt.vulnerableRepoCatches, 0);
    assert.equal(gt.vulnerableReposBlocked, 0);
    const vulnRepo = gt.perRepo.find((r) => r.repo === 'vuln-js');
    assert.ok(vulnRepo.advisoryFindings >= 1, `expected the planted vulnerability reported as advisory, got ${vulnRepo.advisoryFindings}`);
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
    // GT-S.34 re-measure (2026-12-12, engine 1.64.1): 5 of 8 checked; the three WordPress/minified repos report NOT_CHECKED.
    assert.equal(gt.reposChecked, 5);
    assert.equal(gt.reposNotChecked, 3);
    assert.equal(gt.reposChecked + gt.reposNotChecked, gt.reposTotal);
    assert.ok(Date.parse(gt.measuredAt) >= Date.parse('2026-12-12T00:00:00Z'), 'gatetest row must be the fresh measurement');
    assert.ok(String(gt.note || '').includes('GT-S.34'), 'row note records why the pins were re-derived');
    assert.equal(gt.cleanControlFpCount, 0);
    assert.equal(gt.blockingFalsePositiveRate, 0);
    // The standing-aware gate downgrades unproven taint rules to advisory: no blocking catches, advisory findings instead.
    assert.equal(gt.vulnerableRepoCatches, 0);
    const advisory = gt.perRepo.filter((r) => r.category === 'vulnerable-benchmark').reduce((n, r) => n + r.advisoryFindings, 0);
    assert.ok(advisory >= 30, `expected >= 30 advisory findings on the vulnerable benchmarks, got ${advisory}`);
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

describe('Go & gosec competitor bake-off track (benchmarks/bakeoff-go-track.mjs)', () => {
  it('buildGoControlCorpus creates 5 vulnerable and 5 hardened negative control Go files', async () => {
    const goTrack = await import(GO_TRACK_URL);
    const root = makeFixtureDir('gt-go-corpus-');
    const corpus = goTrack.buildGoControlCorpus(root);

    assert.equal(corpus.vulnerableFiles.length, 5);
    assert.equal(corpus.cleanFiles.length, 5);
    assert.equal(corpus.totalFiles, 10);

    const goMod = fs.readFileSync(path.join(root, 'go.mod'), 'utf8');
    assert.match(goMod, /module example\.com\/gatetest-go-bakeoff/);

    const vulnSources = corpus.vulnerableFiles.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
    assert.match(vulnSources, /SELECT id, email FROM users WHERE id = "\s*\+/);
    assert.match(vulnSources, /exec\.Command\("sh",\s*"-c"/);
    assert.match(vulnSources, /InsecureSkipVerify:\s*true/);
    assert.match(vulnSources, /filepath\.Join\("\/srv\/uploads",\s*name\)/);
    assert.match(vulnSources, /"crypto\/des"/);

    const cleanSources = corpus.cleanFiles.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
    assert.match(cleanSources, /WHERE id = \$1/);
    assert.match(cleanSources, /exec\.Command\("git",\s*"status"\)/);
    assert.match(cleanSources, /InsecureSkipVerify:\s*false/);
    assert.match(cleanSources, /filepath\.Clean\(/);
    assert.match(cleanSources, /strings\.HasPrefix\(/);
    assert.match(cleanSources, /"crypto\/sha256"/);
    assert.ok(corpus.cleanFiles.some((f) => f.endsWith('_test.go')), 'expected a *_test.go negative control');
  });

  it('runGosecTrack reports honest NOT CHECKED when gosec binary is unavailable and parses real JSON when present', async () => {
    const goTrack = await import(GO_TRACK_URL);
    const root = makeFixtureDir('gt-go-gosec-');
    goTrack.buildGoControlCorpus(root);

    const missing = goTrack.runGosecTrack(root, { gosecBin: '/nonexistent/gosec' });
    assert.equal(missing.tool, 'gosec');
    assert.equal(missing.status, 'NOT CHECKED');
    assert.equal(missing.reason, 'gosec binary not installed in offline environment');
    assert.equal(missing.reasonCode, 'binary-not-installed');
    assert.equal(missing.findings, 0);
    assert.equal(missing.durationMs, 0);

    const simulated = goTrack.runGosecTrack(root, {
      execFileSyncImpl: () => {
        const err = new Error('gosec found issues');
        err.status = 1;
        err.stdout = JSON.stringify({
          Issues: [
            { rule_id: 'G201', severity: 'MEDIUM', file: path.join(root, 'vuln/sql_concat.go'), line: '10' },
            { rule_id: 'G204', severity: 'MEDIUM', file: path.join(root, 'vuln/cmd_exec.go'), line: '10' },
            { rule_id: 'G402', severity: 'HIGH', file: path.join(root, 'vuln/tls_insecure.go'), line: '10' },
            { rule_id: 'G304', severity: 'MEDIUM', file: path.join(root, 'vuln/path_traversal.go'), line: '12' },
          ],
        });
        throw err;
      },
    });
    assert.equal(simulated.status, 'EXECUTED');
    assert.equal(simulated.findings, 4);
    assert.equal(simulated.truePositives, 4);
    assert.equal(simulated.falsePositives, 0);
    assert.equal(simulated.vulnerableTotal, 5);
    assert.equal(simulated.cleanTotal, 5);
    assert.ok(simulated.durationMs >= 0);
  });

  it('runGateTestGoTrack scores 5/5 TP and 0/5 FP with injected analyzer and reports honest NOT CHECKED when prover absent', async () => {
    const goTrack = await import(GO_TRACK_URL);
    const root = makeFixtureDir('gt-go-prover-');
    const corpus = goTrack.buildGoControlCorpus(root);

    const injected = goTrack.runGateTestGoTrack(root, {
      analyzeGoDirectory: (dir) => ({
        findings: corpus.vulnerableFiles.map((rel, idx) => ({
          ruleId: `go-sec-${idx + 1}`,
          severity: 'HIGH',
          file: path.join(dir, rel),
        })),
      }),
    });
    assert.equal(injected.tool, 'gatetest-go');
    assert.equal(injected.status, 'EXECUTED');
    assert.equal(injected.findings, 5);
    assert.equal(injected.truePositives, 5);
    assert.equal(injected.falsePositives, 0);
    assert.equal(injected.vulnerableTotal, 5);
    assert.equal(injected.cleanTotal, 5);
    assert.equal(injected.recall, 1);
    assert.equal(injected.falsePositiveRate, 0);
    assert.ok(injected.durationMs >= 0);

    const absent = goTrack.runGateTestGoTrack(root, { proverPath: '/nonexistent/src/core/go-ast-prover.js' });
    assert.equal(absent.tool, 'gatetest-go');
    assert.equal(absent.status, 'NOT CHECKED');
    assert.equal(absent.reasonCode, 'prover-not-present');
    assert.equal(absent.findings, 0);
    assert.equal(absent.durationMs, 0);
  });

  it('runBakeoff wires includeGo into scoreboard and markdown with zero host path leaks or temp leaks', async () => {
    const mod = await import(RUNNER_URL);
    const root = makeFixtureDir('gt-bakeoff-go-wire-');
    fs.mkdirSync(path.join(root, 'clean-js'), { recursive: true });
    fs.writeFileSync(path.join(root, 'clean-js', 'index.js'), 'module.exports = 42;\n');

    const board = mod.runBakeoff({
      reposDir: root,
      repos: [{ name: 'clean-js', category: 'clean-control', language: 'js' }],
      tools: ['gatetest'],
      includeGo: true,
      goTrackOpts: {
        gosecBin: '/nonexistent/gosec',
        analyzeGoDirectory: (dir) => ([
          { file: path.join(dir, 'vuln/sql_concat.go') },
          { file: path.join(dir, 'vuln/cmd_exec.go') },
          { file: path.join(dir, 'vuln/tls_insecure.go') },
          { file: path.join(dir, 'vuln/path_traversal.go') },
          { file: path.join(dir, 'vuln/weak_crypto_des.go') },
        ]),
      },
    });

    assert.equal(mod.assertNoHostPathLeaks(board), true);
    assert.ok(board.goTrack, 'goTrack must be attached when includeGo is true');
    assert.equal(board.goTrack.track, 'go-vs-gosec');
    assert.equal(board.goTrack.gatetest.status, 'EXECUTED');
    assert.equal(board.goTrack.gatetest.truePositives, 5);
    assert.equal(board.goTrack.gatetest.falsePositives, 0);
    assert.equal(board.goTrack.gosec.status, 'NOT CHECKED');
    assert.equal(board.goTrack.gosec.reasonCode, 'binary-not-installed');

    const md = mod.formatMarkdownScoreboard(board);
    assert.match(md, /### Go & gosec Control Track/);
    assert.match(md, /\| gatetest-go \| EXECUTED \| 5\/5 \| 0\/5 \|/);
    assert.match(md, /\| gosec \| NOT CHECKED \(/);
  });
});
