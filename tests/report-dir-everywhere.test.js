'use strict';

/**
 * Move 17 — one report location for every writer.
 *
 * Measured 2026-10-15 on a fresh fixture, before this fix:
 *   - `--report-dir OUT --sarif --junit` still wrote `gatetest-results.sarif`
 *     and `gatetest-results.xml` into `<project>/.gatetest/reports/` (both
 *     reporters hardcoded the join — sarif-reporter.js:174, junit-reporter.js:23);
 *   - under `--report-dir OUT` the ETA history alone landed at
 *     `OUT/reports/scan-eta-history.json` while every other file sat flat in `OUT/`;
 *   - the lint cache, the SBOM, mutation and crawl reports and explorer
 *     screenshots ignored both flags;
 *   - the MCP server wrote 8 files into every checkout it scanned
 *     (tests/mcp-writes-nothing.test.js).
 *
 * The contract, per flag, on a temp fixture: default → everything under
 * `<project>/.gatetest/`; `--report-dir OUT` → ZERO files in the fixture,
 * everything flat in OUT; `--no-artifacts` → ZERO files anywhere. The default
 * case is the control: it proves the walk sees writes, so the two "zero"
 * cases are not a probe that is blind.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const paths = require('../src/core/report-paths');
const { GateTestConfig, TestResult } = require('../src/index.js');

const REPO = path.join(__dirname, '..');
const BIN = path.join(REPO, 'bin', 'gatetest.js');

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function fixture(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'm17', version: '1.0.0', dependencies: { lodash: '4.17.21' } }) + '\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = (a, b) => a + b;\n');
  return root;
}

/** Every file under dir, posix-relative. */
function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else out.push(path.relative(base, p).split(path.sep).join('/'));
  }
  return out;
}

/** Files created inside root by fn (directories created empty count too). */
async function created(root, fn) {
  const before = new Set([...walk(root), ...dirs(root)]);
  await fn();
  return [...walk(root), ...dirs(root)].filter((f) => !before.has(f)).sort();
}

function dirs(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    out.push(path.relative(base, p).split(path.sep).join('/') + '/');
    dirs(p, base, out);
  }
  return out;
}

/** Run fn with exactly these artifact env vars (others removed), then restore. */
async function withArtifactEnv(vars, fn) {
  const keys = [paths.ENV_REPORT_DIR, paths.ENV_NO_ARTIFACTS];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function rm(...dirsToRemove) {
  for (const d of dirsToRemove) fs.rmSync(d, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// the one definition
// ---------------------------------------------------------------------------

describe('report-paths — the one definition', () => {
  it('a bare root and a config agree on the default and on the env override', async () => {
    const root = fixture('gt-m17-def-');
    try {
      await withArtifactEnv({}, () => {
        assert.equal(paths.resolveReportDir(root), path.join(root, '.gatetest', 'reports'));
        assert.equal(paths.resolveReportDir(new GateTestConfig(root)), path.join(root, '.gatetest', 'reports'));
      });
      await withArtifactEnv({ GATETEST_REPORT_DIR: 'out' }, () => {
        assert.equal(paths.resolveReportDir(root), path.join(root, 'out'));
        assert.equal(paths.resolveReportDir(new GateTestConfig(root)), path.join(root, 'out'));
        assert.equal(paths.resolveMemoryRoot(root), path.join(root, 'out'), 'one flat directory under --report-dir');
      });
    } finally { rm(root); }
  });

  it('a config built under the env does not leak it into the next config (shared-default mutation)', async () => {
    // Measured 2026-10-15: GateTestConfig assigned the override into
    // DEFAULT_CONFIG's own nested `reporting` object, so one config built
    // under GATETEST_REPORT_DIR made every later one in the process (the MCP
    // server, the website) write there too.
    const root = fixture('gt-m17-leak-');
    try {
      await withArtifactEnv({ GATETEST_REPORT_DIR: 'out', GATETEST_NO_ARTIFACTS: '1' }, () => new GateTestConfig(root));
      await withArtifactEnv({}, () => {
        const next = new GateTestConfig(root);
        assert.equal(next.get('reporting.outputDir'), paths.DEFAULT_REPORT_DIR);
        assert.equal(next.get('reporting.noArtifacts'), false);
      });
    } finally { rm(root); }
  });

  it('artifactsDisabled reads the env and a config flag', async () => {
    await withArtifactEnv({}, () => {
      assert.equal(paths.artifactsDisabled(), false);
      assert.equal(paths.artifactsDisabled({ get: (k) => k === 'reporting.noArtifacts' }), true);
    });
    await withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, () => assert.equal(paths.artifactsDisabled(), true));
  });

  it('writableReportDir creates the dir, or returns null and creates nothing', async () => {
    const root = fixture('gt-m17-wrd-');
    try {
      const none = await created(root, () => withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, () => {
        assert.equal(paths.writableReportDir(root), null);
      }));
      assert.deepEqual(none, []);
      const made = await created(root, () => withArtifactEnv({}, () => paths.writableReportDir(root)));
      assert.deepEqual(made, ['.gatetest/', '.gatetest/reports/']);
    } finally { rm(root); }
  });
});

describe('applyEmbedderArtifactPolicy — what an embedder (MCP) may write', () => {
  it('nothing, by default', () => {
    const env = {};
    assert.deepEqual(paths.applyEmbedderArtifactPolicy(env), { mode: 'none' });
    assert.equal(env.GATETEST_NO_ARTIFACTS, '1');
  });
  it('an ABSOLUTE GATETEST_REPORT_DIR is honoured', () => {
    const dir = path.join(os.tmpdir(), 'gt-m17-abs');
    const env = { GATETEST_REPORT_DIR: dir };
    assert.deepEqual(paths.applyEmbedderArtifactPolicy(env), { mode: 'report-dir', dir });
    assert.equal(env.GATETEST_NO_ARTIFACTS, undefined);
  });
  it('a RELATIVE one would land in each checkout — dropped, and said so', () => {
    const env = { GATETEST_REPORT_DIR: 'out' };
    assert.deepEqual(paths.applyEmbedderArtifactPolicy(env), { mode: 'none', droppedRelative: 'out' });
    assert.equal(env.GATETEST_REPORT_DIR, undefined);
    assert.equal(env.GATETEST_NO_ARTIFACTS, '1');
  });
  it('an explicit no-artifacts beats an absolute dir', () => {
    const env = { GATETEST_REPORT_DIR: path.join(os.tmpdir(), 'x'), GATETEST_NO_ARTIFACTS: '1' };
    assert.equal(paths.applyEmbedderArtifactPolicy(env).mode, 'none');
  });
});

// ---------------------------------------------------------------------------
// every in-process writer, per mode
// ---------------------------------------------------------------------------

/** Drive every writer that does not need a browser, a test run or a crawl. */
async function runEveryWriter(root) {
  const config = new GateTestConfig(root);
  // SBOM (module)
  const Sbom = require('../src/modules/sbom');
  const sbomResult = new TestResult('sbom');
  await new Sbom().run(sbomResult, config);
  // ESLint cache location (module) — the dir is made here, the file by eslint
  const Lint = require('../src/modules/lint');
  const lintFlags = new Lint()._eslintCacheFlags(root);
  // Mutation report (module)
  const Mutation = require('../src/modules/mutation');
  new Mutation()._writeReport(root, { score: 100, killed: 1, survived: 0, totalMutants: 1, threshold: 80, survivors: [] });
  // ETA history
  require('../src/core/scan-history').recordRun(root, { fileCount: 1, results: [{ module: 'syntax', duration: 5 }] });
  // File-hash cache
  const { GateTestCache } = require('../src/core/cache');
  new GateTestCache(root).save();
  // SARIF + JUnit reporters, fed a real suite:end
  const { EventEmitter } = require('node:events');
  const { SarifReporter } = require('../src/reporters/sarif-reporter');
  const { JunitReporter } = require('../src/reporters/junit-reporter');
  const runner = new EventEmitter();
  new SarifReporter(runner, config);
  new JunitReporter(runner, config);
  runner.emit('suite:end', {
    gateStatus: 'PASSED', duration: 1, results: [], projectRoot: root,
    checks: { total: 0, passed: 0, errors: 0, warnings: 0, failed: 0 },
    modules: { total: 0, passed: 0, failed: 0, skipped: 0 },
  });
  return { sbomResult, lintFlags };
}

const EXPECTED_FLAT = ['gatetest-results.sarif', 'gatetest-results.xml', 'mutation-report.json', 'scan-eta-history.json', 'sbom.cyclonedx.json', 'cache.json'];

describe('every writer — default / --report-dir / --no-artifacts', () => {
  it('default (control): every file lands under <project>/.gatetest/', async () => {
    const root = fixture('gt-m17-w-default-');
    try {
      const files = await created(root, () => withArtifactEnv({}, () => runEveryWriter(root)));
      assert.ok(files.length > 0, 'control: the probe sees writes');
      for (const f of files) assert.match(f, /^\.gatetest\//, `${f} is outside .gatetest/`);
      for (const name of ['reports/gatetest-results.sarif', 'reports/gatetest-results.xml', 'reports/mutation-report.json', 'reports/scan-eta-history.json', 'sbom.cyclonedx.json', 'cache.json']) {
        assert.ok(files.includes(`.gatetest/${name}`), `default layout keeps .gatetest/${name}`);
      }
    } finally { rm(root); }
  });

  it('--report-dir: ZERO files in the fixture, everything flat in the named dir', async () => {
    const root = fixture('gt-m17-w-rd-');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-w-out-'));
    try {
      let lintFlags;
      const files = await created(root, () => withArtifactEnv({ GATETEST_REPORT_DIR: out }, async () => {
        ({ lintFlags } = await runEveryWriter(root));
      }));
      assert.deepEqual(files, [], `written into the checkout under --report-dir: ${files.join(', ')}`);
      const got = walk(out);
      for (const name of EXPECTED_FLAT) assert.ok(got.includes(name), `${name} flat in --report-dir (got ${got.join(', ')})`);
      assert.equal(got.some((f) => f.startsWith('reports/')), false, 'no nested reports/ inside --report-dir');
      assert.ok(lintFlags.includes(path.join(out, '.eslintcache')), 'lint cache follows --report-dir');
    } finally { rm(root, out); }
  });

  it('--no-artifacts: ZERO files in the fixture, and the SBOM check does not claim a file', async () => {
    const root = fixture('gt-m17-w-none-');
    try {
      let sbomResult; let lintFlags;
      const files = await created(root, () => withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, async () => {
        ({ sbomResult, lintFlags } = await runEveryWriter(root));
      }));
      assert.deepEqual(files, [], `written under --no-artifacts: ${files.join(', ')}`);
      assert.equal(lintFlags, '', 'no eslint --cache under --no-artifacts');
      const gen = sbomResult.checks.find((c) => c.name === 'sbom:generated');
      assert.match(gen.message, /not written to disk/);
    } finally { rm(root); }
  });

  it('crawl report: follows --report-dir; under --no-artifacts it leaves the checkout for the OS temp dir', async () => {
    const { crawlReportPaths } = require('../src/modules/live-crawler-report');
    const root = fixture('gt-m17-crawl-');
    try {
      await withArtifactEnv({ GATETEST_REPORT_DIR: path.join(root, '..', 'elsewhere') }, () => {
        assert.equal(crawlReportPaths(root, 'https://example.com').reportDir, path.resolve(root, '..', 'elsewhere'));
      });
      await withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, () => {
        const { reportDir } = crawlReportPaths(root, 'https://example.com');
        assert.equal(path.relative(root, reportDir).startsWith('..'), true, 'not inside the checkout');
      });
    } finally { rm(root); }
  });
});

// ---------------------------------------------------------------------------
// visualRegression — baselines and per-run PNGs, per flag
// (independent review, 2026-10-16: at 53349124 this module still wrote its
// baseline and current/diff PNGs into <project>/.gatetest/visual-baselines
// whatever --report-dir or --no-artifacts said)
// ---------------------------------------------------------------------------

/** A 4x4 PNG of one grey level, and a browser double that screenshots it. */
function solidPng(level) {
  const { PNG } = require('pngjs');
  const png = new PNG({ width: 4, height: 4 });
  png.data.fill(level);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  return PNG.sync.write(png);
}
function browserShowing(buffer) {
  const page = { goto: async () => {}, addStyleTag: async () => {}, evaluate: async () => {}, waitForTimeout: async () => {}, screenshot: async () => buffer, close: async () => {} };
  return { newContext: async () => ({ newPage: async () => page, close: async () => {} }) };
}

/** Two visual runs on root under the current env: first creates, second diffs. */
async function twoVisualRuns(root) {
  const VisualRegression = require('../src/modules/visual-regression');
  const m = new VisualRegression();
  const storage = m._resolveStorage(new GateTestConfig(root), {});
  const checks = [];
  const result = { addCheck: (name, passed, details) => checks.push({ name, passed, ...details }) };
  for (const level of [255, 0]) {
    await m._checkRoute({
      browser: browserShowing(solidPng(level)), baseUrl: 'https://example.com', route: '/', viewport: { name: 'desktop', width: 4, height: 4 },
      platform: 'example', ...storage, threshold: 5, waitMs: 0, maskSelectors: [], moduleCfg: { autoMaskDynamicContent: false, collectFacts: false }, result,
    });
  }
  return checks;
}

describe('visualRegression — baselines and current/diff PNGs per flag', () => {
  it('default (control): baseline, current and diff under <project>/.gatetest/visual-baselines', async () => {
    const root = fixture('gt-m17-vr-default-');
    try {
      let checks;
      const files = await created(root, () => withArtifactEnv({}, async () => { checks = await twoVisualRuns(root); }));
      for (const f of ['example/desktop/index.png', 'example/desktop/current/index.png', 'example/desktop/diff/index.png']) {
        assert.ok(files.includes(`.gatetest/visual-baselines/${f}`), `${f} (got ${files.join(', ')})`);
      }
      assert.equal(checks[1].passed, false, 'control: the second run really diffed');
    } finally { rm(root); }
  });

  it('--report-dir OUT: ZERO files in the fixture; baseline, current and diff in OUT', async () => {
    const root = fixture('gt-m17-vr-rd-');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-vr-out-'));
    try {
      let checks;
      const files = await created(root, () => withArtifactEnv({ GATETEST_REPORT_DIR: out }, async () => { checks = await twoVisualRuns(root); }));
      assert.deepEqual(files, [], `written into the checkout: ${files.join(', ')}`);
      const got = walk(out);
      for (const f of ['example/desktop/index.png', 'example/desktop/current/index.png', 'example/desktop/diff/index.png']) {
        assert.ok(got.includes(`visual-baselines/${f}`), `${f} in OUT (got ${got.join(', ')})`);
      }
      assert.equal(checks[1].passed, false, 'the second run compared against the baseline it wrote to OUT');
    } finally { rm(root, out); }
  });

  it('a committed baseline in the project is still the one compared against under --report-dir', async () => {
    const root = fixture('gt-m17-vr-commit-');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-vr-cout-'));
    try {
      const committed = path.join(root, '.gatetest', 'visual-baselines', 'example', 'desktop');
      fs.mkdirSync(committed, { recursive: true });
      fs.writeFileSync(path.join(committed, 'index.png'), solidPng(0));
      let checks;
      const files = await created(root, () => withArtifactEnv({ GATETEST_REPORT_DIR: out }, async () => { checks = await twoVisualRuns(root); }));
      assert.deepEqual(files, [], `written into the checkout: ${files.join(', ')}`);
      assert.equal(checks[0].passed, false, 'run 1 (white) differs from the committed (black) baseline');
      assert.equal(checks[1].passed, true, 'run 2 (black) matches it');
      assert.equal(walk(out).includes('visual-baselines/example/desktop/index.png'), false, 'no second baseline was made');
    } finally { rm(root, out); }
  });

  it('--no-artifacts: ZERO files anywhere, and a route with no baseline is NOT CHECKED, never a pass', async () => {
    const root = fixture('gt-m17-vr-none-');
    try {
      let checks;
      const files = await created(root, () => withArtifactEnv({ GATETEST_NO_ARTIFACTS: '1' }, async () => { checks = await twoVisualRuns(root); }));
      assert.deepEqual(files, [], `written under --no-artifacts: ${files.join(', ')}`);
      for (const c of checks) {
        assert.equal(c.passed, false, 'not a pass');
        assert.equal(c.notChecked, true, 'said, as not checked');
        assert.match(c.message, /^Not checked: .*no baseline/);
      }
    } finally { rm(root); }
  });
});

// ---------------------------------------------------------------------------
// a child scan whose report the PARENT reads back (webhook server, reliability
// adapter) — its own dir, passed explicitly, never the ambient env one
// (independent review, 2026-10-16: with an absolute GATETEST_REPORT_DIR in
// the server env, concurrent customer scans shared one report file)
// ---------------------------------------------------------------------------

describe('isolatedChildReport — one report dir per child scan', () => {
  it('two scans under the same absolute ambient GATETEST_REPORT_DIR get two different dirs, neither the shared one', async () => {
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-shared-'));
    try {
      await withArtifactEnv({ GATETEST_REPORT_DIR: shared }, () => {
        const a = paths.isolatedChildReport('webhook');
        const b = paths.isolatedChildReport('webhook');
        try {
          assert.notEqual(a.dir, b.dir);
          for (const c of [a, b]) {
            assert.notEqual(path.resolve(c.dir), path.resolve(shared));
            assert.deepEqual(c.args, ['--report-dir', c.dir]);
            assert.equal(c.latestReport, path.join(c.dir, paths.LATEST_JSON_REPORT));
            assert.equal(c.env[paths.ENV_NO_ARTIFACTS], '0', 'the parent needs the report');
          }
        } finally { a.cleanup(); b.cleanup(); }
        assert.equal(fs.existsSync(a.dir), false, 'cleanup removes it');
      });
    } finally { rm(shared); }
  });

  it('src/app-server.js passes the child its own --report-dir and reads only that', () => {
    const src = fs.readFileSync(path.join(REPO, 'src', 'app-server.js'), 'utf8');
    const code = src.split('\n').filter((l) => !/^\s*(?:\*|\/\/)/.test(l)).join('\n');
    assert.match(code, /const childReport = isolatedChildReport\('webhook'\)/);
    assert.match(code, /'--project', tmpDir, \.\.\.childReport\.args\]/, 'the child is TOLD where to write');
    assert.match(code, /env: \{ \.\.\.process\.env, \.\.\.childReport\.env \}/);
    assert.match(code, /const reportPath = childReport\.latestReport;/, 'the parent reads where it told the child to write');
    assert.doesNotMatch(code, /resolveReportDir\(/, 'never the ambient report dir');
    assert.match(code, /childReport\.cleanup\(\)/);
  });
});

// ---------------------------------------------------------------------------
// the CLI, end to end, per flag — with every opt-in report on
// ---------------------------------------------------------------------------

/**
 * The child's env, the same on every machine. Telemetry is pinned OFF: it is
 * what the standard and CI scan steps export, it keeps the test off the
 * network, and memory.json is written only under telemetry consent — so an
 * assertion on it passed or failed with the caller's shell (independent
 * review, 2026-10-16: red under GATETEST_NO_TELEMETRY=1, green without).
 */
function childEnv(extra = {}) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', ...extra };
  for (const k of ['GATETEST_REPORT_DIR', 'GATETEST_NO_ARTIFACTS', 'GATETEST_TELEMETRY']) if (!(k in extra)) delete env[k];
  return env;
}

function cli(args, env) {
  try {
    execFileSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 });
  } catch (err) {
    if (err.status === null || err.status === undefined) throw err; // a timeout/crash, not a gate verdict
  }
}

const REPORT_FLAGS = ['--suite', 'quick', '--sarif', '--junit', '--compliance'];

describe('gatetest --suite quick --sarif --junit --compliance — files inside the fixture, per flag', () => {
  it('default (control): SARIF and JUnit are written, under .gatetest/reports/', async () => {
    const root = fixture('gt-m17-cli-default-');
    try {
      const files = await created(root, () => cli([...REPORT_FLAGS, '--project', root], childEnv()));
      assert.ok(files.includes('.gatetest/reports/gatetest-results.sarif'), files.join(', '));
      assert.ok(files.includes('.gatetest/reports/gatetest-results.xml'));
      for (const f of files) assert.match(f, /^\.gatetest\//);
    } finally { rm(root); }
  });

  it('--report-dir OUT: zero files in the fixture; SARIF, JUnit and ETA history flat in OUT', async () => {
    const root = fixture('gt-m17-cli-rd-');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-cli-out-'));
    try {
      const files = await created(root, () => cli([...REPORT_FLAGS, '--project', root, '--report-dir', out], childEnv()));
      assert.deepEqual(files, [], `written into the checkout: ${files.join(', ')}`);
      const got = walk(out);
      // Files every run writes whatever the telemetry consent; memory.json is
      // consent-gated and is pinned by the in-process test below instead.
      for (const name of ['gatetest-results.sarif', 'gatetest-results.xml', 'gatetest-report-latest.json', 'gatetest-compliance-latest.json', 'scan-eta-history.json', 'scan-history.json', 'memory/fingerprint.json']) {
        assert.ok(got.includes(name), `${name} in OUT (got ${got.join(', ')})`);
      }
      assert.equal(got.some((f) => f.startsWith('reports/')), false, 'one flat layout');
    } finally { rm(root, out); }
  });

  it('memory.json (written under telemetry consent) follows --report-dir too', async () => {
    const memory = require('../src/core/persistent-memory');
    const root = fixture('gt-m17-mem-');
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-mem-out-'));
    try {
      const files = await created(root, () => withArtifactEnv({ GATETEST_REPORT_DIR: out }, () => memory.save(root, memory.load(root))));
      assert.deepEqual(files, [], `written into the checkout: ${files.join(', ')}`);
      assert.deepEqual(walk(out), ['memory.json']);
    } finally { rm(root, out); }
  });

  it('an explicit --report-dir beats an ambient absolute GATETEST_REPORT_DIR (what the webhook parent relies on)', async () => {
    const root = fixture('gt-m17-cli-iso-');
    const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-cli-shared-'));
    const child = paths.isolatedChildReport('test');
    try {
      const env = childEnv({ GATETEST_REPORT_DIR: shared, GATETEST_NO_ARTIFACTS: '1', ...child.env });
      cli(['--suite', 'quick', '--project', root, ...child.args], env);
      assert.ok(fs.existsSync(child.latestReport), `the report is where the parent told the child to write (got ${walk(child.dir).join(', ')})`);
      assert.deepEqual(walk(shared), [], 'nothing in the dir every concurrent scan shares');
    } finally { child.cleanup(); rm(root, shared); }
  });

  it('--no-artifacts: zero files in the fixture', async () => {
    const root = fixture('gt-m17-cli-none-');
    try {
      const files = await created(root, () => cli([...REPORT_FLAGS, '--project', root, '--no-artifacts'], childEnv()));
      assert.deepEqual(files, [], `written under --no-artifacts: ${files.join(', ')}`);
    } finally { rm(root); }
  });
});

// ---------------------------------------------------------------------------
// tripwire — a second report-location definition anywhere else
// ---------------------------------------------------------------------------

describe('one definition — no other file builds a .gatetest artifact path', () => {
  // Each entry is not a writer of scan artifacts, with the reason.
  const ALLOWED = new Map([
    ['src/core/report-paths.js', 'the one definition'],
    ['src/core/ci-generator.js', 'generated CI YAML for a customer workflow running the default layout'],
    ['src/core/claude-md-generator.js', 'generated agent instructions naming the default report path'],
    ['src/api/admin-overview.js', "the hosted service's own report store, not a scanned checkout"],
  ]);
  const SHAPE = /\.gatetest\/(?:reports|memory|screenshots)\b|['"]\.gatetest['"]\s*,\s*['"](?:reports|memory|screenshots)['"]/;

  function sources(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) sources(p, out);
      else if (/\.(?:c|m)?js$/.test(e.name)) out.push(p);
    }
    return out;
  }

  it('every hit is in the allow-list (comments are not code)', () => {
    const hits = [];
    for (const file of [...sources(path.join(REPO, 'src')), ...sources(path.join(REPO, 'bin'))]) {
      const rel = path.relative(REPO, file).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        const code = line.trim();
        if (/^(?:\*|\/\/|\/\*)/.test(code)) return;
        if (code.includes('// report-paths: ')) return; // a reasoned, per-line exemption
        if (SHAPE.test(code)) hits.push(`${rel}:${i + 1}: ${code}`);
      });
    }
    assert.deepEqual(hits, [], 'build the path with src/core/report-paths.js instead');
  });

  it('control: the shape fires on the two forms the old reporters used', () => {
    assert.ok(SHAPE.test("path.join(this.config.projectRoot, '.gatetest', 'reports')"));
    assert.ok(SHAPE.test("path.resolve(projectRoot, '.gatetest/reports')"));
    assert.equal(SHAPE.test("path.join(root, '.gatetest', 'accepted-risks.json')"), false, 'a committed input is not an artifact');
  });
});
