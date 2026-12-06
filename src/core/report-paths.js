'use strict';
/**
 * Where GateTest writes inside (or instead of inside) the SCANNED repo — the
 * one definition every writer and reader resolves through (Doctrine #4).
 *
 * Customer complaint C22 (2026-09-25): every scan wrote ~134 KB into the
 * scanned checkout with no CLI opt-out. `--report-dir` / `GATETEST_REPORT_DIR`
 * relocate all of it to one place; `--no-artifacts` / `GATETEST_NO_ARTIFACTS=1`
 * writes none of it. Both are normalized into the env vars below by
 * `bin/gatetest.js` BEFORE `GateTestConfig` or any memory store is built.
 *
 * Move 17 audit (2026-10-15, measured on a fresh fixture): the C22 fix only
 * reached the writers that already imported this file. `--report-dir OUT
 * --sarif --junit` still wrote `gatetest-results.sarif` / `.xml` into
 * `<project>/.gatetest/reports/` (both reporters hardcoded the join), the
 * ETA history landed at `OUT/reports/` while every other file sat flat in
 * `OUT/`, and the MCP server wrote 8 files into every checkout it scanned.
 *
 * THE SPLIT — committed inputs versus generated outputs (the one statement of
 * it; the 2026-10-28 defect below is why it is stated, not implied):
 *
 * | Class            | Where                          | Follows --report-dir? | Holds                                                                 |
 * |------------------|--------------------------------|-----------------------|-----------------------------------------------------------------------|
 * | committed input  | `<project>/.gatetest`          | NEVER                 | baseline.json, accepted-risks.json, config.json, modules/, visual-baselines/ (read AND written there) |
 * | report dir       | `<project>/.gatetest/reports`  | yes, to `OUT`         | JSON / HTML / SARIF / JUnit / compliance reports, scan history, ETA history, mutation + crawl reports |
 * | artifact root    | `<project>/.gatetest`          | yes, to `OUT`         | memory.json, memory/, .eslintcache, sbom.cyclonedx.json, screenshots/, cache.json |
 *
 * Nothing GateTest GENERATES lives anywhere else in the project, and nothing
 * the user COMMITS ever moves. `resolveCommittedRoot` is the one answer for
 * the first row, `resolveMemoryRoot` / `resolveReportDir` for the other two.
 *
 * Seeds: `memory.json` and `memory/false-positives.json` are generated
 * (every run rewrites them) but teams also commit them, and they change the
 * verdict (the noise model softens a chronically dismissed module). They are
 * WRITTEN under the artifact root and READ through `resolveSeededRead`: the
 * artifact-root copy when it exists, else the committed copy. So a first run
 * into a fresh `--report-dir` starts from the committed state, and every
 * later run continues from its own.
 *
 * Defect 2026-10-28 (reviewer's fixture): the baseline was read through
 * `resolveMemoryRoot`, so `--report-dir <fresh>` turned a default run's
 * `GATE: PASSED, Errors: 0` ("4 pre-existing finding(s) baselined") into
 * `GATE: BLOCKED, Errors: 1`. Every CI that passed `--report-dir` lost its
 * committed baseline. `tests/baseline-report-dir.test.js` pins it.
 *
 * `--no-artifacts`: neither directory is written. The crawl report is the one
 * file a run must read back (its exit code is built from it), so under
 * `--no-artifacts` it goes to the OS temp dir — still never the checkout.
 *
 * Precedence for the report dir: CLI flag > env var > `.gatetest.json`
 * `reporting.outputDir` > default. The configured `reporting.outputDir` is
 * only visible to callers holding a `config`; a caller holding a bare
 * project root gets flag > env > default. Committed INPUTS (`.gatetest.json`,
 * `.gatetest/baseline.json`, `.gatetest/accepted-risks.json`, visual
 * baselines) are not artifacts and never move (see THE SPLIT above).
 *
 * `tests/report-dir-everywhere.test.js` fails on a `.gatetest` + `reports`
 * path built anywhere else under `src/` or `bin/`.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findRepoRoot } = require('./repo-root');

const READONLY_ERR_CODES = new Set(['EROFS', 'EACCES', 'EPERM']);

function isReadOnlyError(err) {
  return Boolean(err && READONLY_ERR_CODES.has(err.code));
}

function fallbackArtifactRoot(baseDir) {
  const digest = crypto.createHash('sha256').update(path.resolve(baseDir)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), 'gatetest-readonly', digest);
}

function isExistingDirUnwritable(targetDir, baseDir) {
  let baseStat;
  try { baseStat = fs.statSync(baseDir); } catch { return false; } // error-ok: non-existent path (e.g. unit-test fixture) is not an unwritable mount
  if (!baseStat.isDirectory()) return false;
  let probe = path.resolve(targetDir);
  const stop = path.resolve(baseDir);
  if (!isInsideRoot(stop, probe)) return false;
  while (probe !== stop && isInsideRoot(stop, probe)) {
    try { if (fs.statSync(probe).isDirectory()) break; } catch { /* error-ok: walk up to nearest existing ancestor */ }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    fs.accessSync(probe, fs.constants.W_OK);
    return false;
  } catch (err) {
    return isReadOnlyError(err);
  }
}

function resolveDefaultArtifactRoot(projectRoot) {
  const base = artifactBase(projectRoot);
  const preferred = path.join(base, DEFAULT_ROOT_DIR);
  return isExistingDirUnwritable(preferred, base) ? fallbackArtifactRoot(base) : preferred;
}

function resolveDefaultReportDir(projectRoot) {
  const base = artifactBase(projectRoot);
  const preferred = path.join(base, DEFAULT_REPORT_DIR);
  return isExistingDirUnwritable(preferred, base) ? path.join(fallbackArtifactRoot(base), 'reports') : preferred;
}

/**
 * Where the default `.gatetest/` tree lives: the repo root, so scanning a
 * subdirectory never writes into the scanned source tree (#19547). A scan
 * path that already owns a `.gatetest` directory keeps it (a package with
 * its own committed baseline).
 * @param {string} projectRoot
 */
function artifactBase(projectRoot) {
  const here = path.resolve(projectRoot);
  if (fs.existsSync(path.join(here, DEFAULT_ROOT_DIR))) return here;
  return findRepoRoot(here);
}

/** Default reports directory, relative to the project root. */
const DEFAULT_REPORT_DIR = '.gatetest/reports';

/**
 * File names each reporter writes inside the reports directory. The CI
 * templates (src/core/ci-templates) publish these by name, so they live
 * here once: until 2026-10-15 the generated GitHub workflow uploaded
 * `gatetest-report.html`, a file no reporter has ever written (the HTML
 * reporter writes `gatetest-report-latest.html`), and nothing noticed.
 */
const REPORT_FILE_NAMES = Object.freeze({
  junit: 'gatetest-results.xml',
  sarif: 'gatetest-results.sarif',
  gitlabCodeQuality: 'gl-code-quality-report.json',
  gitlabSast: 'gl-sast-report.json',
  bitbucketCodeInsights: 'bb-code-insights-report.json',
  azureDevOpsPrStatus: 'ado-pr-status.json',
  latestJson: 'gatetest-report-latest.json',
  latestHtml: 'gatetest-report-latest.html',
});

/**
 * The default-location path of one report, repo-relative and POSIX-joined,
 * as a CI file names it.
 * @param {keyof typeof REPORT_FILE_NAMES} kind
 */
function defaultReportPath(kind) {
  const name = REPORT_FILE_NAMES[kind];
  if (!name) throw new Error(`Unknown report kind: ${kind}. Known: ${Object.keys(REPORT_FILE_NAMES).join(', ')}`);
  return `${DEFAULT_REPORT_DIR}/${name}`;
}

const OUTPUT_EXTS = new Set(['.json', '.sarif', '.xml', '.html']);
const OUTPUT_FIRST_WORDS = new Set(['report', 'reports', 'results', 'result', 'findings', 'scan', 'output', 'pci', 'eaa', 'cra', 'compliance']);
const OUTPUT_NAMES = new Set(Object.values(REPORT_FILE_NAMES));

// The suite names of `gatetest --suite <name>` (src/core/config.js DEFAULT_CONFIG.suites; a test pins
// the two together). Listed here, not required from there: config.js pulls in the whole registry.
const SUITE_WORDS = new Set(['quick', 'standard', 'full', 'live', 'nuclear', 'no-slop', 'wp', 'web']);

function configuredReportDirRel(projectRoot) {
  const candidates = [process.env[ENV_REPORT_DIR]];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(projectRoot, '.gatetest.json'), 'utf-8'));
    candidates.push(cfg && cfg.reporting && cfg.reporting.outputDir);
  } catch { /* error-ok — no or unreadable .gatetest.json: no configured report dir to exclude */ }
  const rels = [];
  for (const c of candidates) {
    if (typeof c !== 'string' || !c) continue;
    const rel = path.relative(projectRoot, path.resolve(projectRoot, c)).split(path.sep).join('/');
    if (rel && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel)) rels.push(rel);
  }
  return rels;
}

/**
 * Is this file GateTest's own report output, rather than the scanned
 * repository's source? The one answer `BaseModule._collectFiles` asks
 * (Doctrine #4). 2026-11-21 (Nyilo merge-gate run 264): the CI step writes
 * `gatetest --suite full --json > gatetest-full.json` into the checkout, the
 * file was read while still being written, and the syntax module blocked the
 * gate on `gatetest-full.json: Unexpected end of JSON input` — GateTest
 * reviewing its own half-written verdict.
 *
 * Three exact shapes, matched on path SEGMENTS and a whole file name, never a
 * substring:
 *  1. a file named like a reporter's output (`REPORT_FILE_NAMES`) at the repo
 *     root or directly in the report dir;
 *  2. a repo-root file `gatetest-<word>[-<word>].<json|sarif|xml|html>` whose
 *     first word is a suite or report word (the shell redirect convention:
 *     `gatetest-full.json`, `gatetest-quick.sarif`, `gatetest-report.json`);
 *  3. anything under a configured / env-named report directory that is a
 *     subdirectory of the project (`reporting.outputDir`, `--report-dir`).
 * `config.json`, `data.json` and every other name stay scanned.
 *
 * @param {string} projectRoot
 * @param {string} absFile absolute path of the candidate file
 * @param {string[]} [dirs] the configured report dirs, when the caller walks many files (`configuredReportDirRel`)
 * @returns {boolean}
 */
function isGateTestOutputFile(projectRoot, absFile, dirs = configuredReportDirRel(projectRoot)) {
  const rel = path.relative(projectRoot, absFile).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) return false;
  for (const dir of dirs) {
    if (rel.startsWith(`${dir}/`)) return true;
  }
  if (rel.includes('/')) return false;
  const ext = path.extname(rel).toLowerCase();
  if (!OUTPUT_EXTS.has(ext)) return false;
  if (OUTPUT_NAMES.has(rel)) return true;
  const m = /^gatetest-([a-z0-9]+(?:-[a-z0-9]+)*)\.[a-z]+$/.exec(rel);
  if (!m) return false;
  const stem = m[1].replace(/-latest$/, '');
  return SUITE_WORDS.has(stem) || OUTPUT_FIRST_WORDS.has(stem.split('-')[0]);
}

/** Default artifact root (memory stores, caches), relative to the project root. */
const DEFAULT_ROOT_DIR = '.gatetest';

/** `--report-dir <path>` / `GATETEST_REPORT_DIR` — redirects every writer. */
const ENV_REPORT_DIR = 'GATETEST_REPORT_DIR';

/** `--no-artifacts` / `GATETEST_NO_ARTIFACTS=1` — suppresses every disk write. */
const ENV_NO_ARTIFACTS = 'GATETEST_NO_ARTIFACTS';

/** A GateTestConfig-shaped object (has `get` and `projectRoot`). */
function isConfig(x) {
  return Boolean(x) && typeof x === 'object' && typeof x.get === 'function' && typeof x.projectRoot === 'string';
}

/**
 * Absolute reports directory.
 *
 * Accepts a config (reporters, modules — honours `.gatetest.json`
 * `reporting.outputDir`, which `GateTestConfig` has already overlaid with
 * the flag/env pair) or a bare project root string (memory stores, scan
 * history, the crawl report, out-of-process readers — flag/env/default).
 *
 * @param {{ get(key: string): any, projectRoot: string } | string} configOrRoot
 * @returns {string}
 */
function hasExplicitReportDir(options) {
  return Boolean((options && options.reportDir) || process.env[ENV_REPORT_DIR]);
}

function isInsideRoot(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isExplicitReportDir(configOrRoot) {
  if (process.env[ENV_REPORT_DIR]) return true;
  if (isConfig(configOrRoot)) {
    const configured = configOrRoot.get('reporting.outputDir') || DEFAULT_REPORT_DIR;
    return configured !== DEFAULT_REPORT_DIR;
  }
  return false;
}

function resolveReportDir(configOrRoot) {
  if (isConfig(configOrRoot)) {
    const configured = configOrRoot.get('reporting.outputDir') || DEFAULT_REPORT_DIR;
    if (configured === DEFAULT_REPORT_DIR) return resolveDefaultReportDir(configOrRoot.projectRoot);
    const resolved = path.resolve(configOrRoot.projectRoot, configured);
    if (configOrRoot._runnerOptions && configOrRoot._runnerOptions.hosted === true && !isInsideRoot(configOrRoot.projectRoot, resolved)) {
      return resolveDefaultReportDir(configOrRoot.projectRoot);
    }
    return resolved;
  }
  const projectRoot = String(configOrRoot || process.cwd());
  const override = process.env[ENV_REPORT_DIR];
  if (override) return path.resolve(projectRoot, override);
  return resolveDefaultReportDir(projectRoot);
}

/**
 * Absolute root of the COMMITTED inputs: `<project>/.gatetest`, always.
 * `--report-dir` / `GATETEST_REPORT_DIR` never move it, because a file the
 * user commits is read from, and (for `gatetest --baseline`) written to, the
 * place they commit it. Never use `resolveMemoryRoot` for a file a person
 * authors or commits.
 *
 * @param {string} projectRoot
 */
function resolveCommittedRoot(projectRoot) {
  return path.join(artifactBase(projectRoot || process.cwd()), DEFAULT_ROOT_DIR);
}

/**
 * Absolute artifact root: memory stores, caches, the SBOM, screenshots.
 *
 * When `--report-dir` / `GATETEST_REPORT_DIR` has redirected reports away
 * from the default, this relocates to that SAME path (not underneath a
 * second `.gatetest` inside it) — a directory the customer named is the one
 * place they agreed GateTest may write, full stop.
 *
 * @param {string} projectRoot
 */
function resolveMemoryRoot(projectRoot) {
  const override = process.env[ENV_REPORT_DIR];
  if (override) return path.resolve(projectRoot, override);
  return resolveDefaultArtifactRoot(projectRoot);
}

/**
 * Where to READ a generated-but-committable file (see "Seeds" above):
 * `<artifact root>/<rel>` when it exists there, else `<committed root>/<rel>`
 * when that exists, else the artifact-root path (so a writer and a reader
 * that find nothing still agree on one path). Identical to the plain
 * artifact-root join when `--report-dir` is not in play.
 *
 * Writers keep joining `resolveMemoryRoot`; only readers use this.
 *
 * @param {string} projectRoot
 * @param {...string} segments path under the artifact root, e.g. `'memory', 'false-positives.json'`
 * @returns {string}
 */
function resolveSeededRead(projectRoot, ...segments) {
  const own = path.join(resolveMemoryRoot(projectRoot), ...segments);
  if (fs.existsSync(own)) return own;
  const committed = path.join(resolveCommittedRoot(projectRoot), ...segments);
  return fs.existsSync(committed) ? committed : own;
}

/**
 * Are on-disk artifacts suppressed? Reads the env pair, and — when a config
 * is passed — `reporting.noArtifacts` too (which `GateTestConfig` sets from
 * the same env, so a config holder and a bare-root holder always agree).
 *
 * @param {{ get(key: string): any } | undefined} [config]
 */
function artifactsDisabled(config) {
  // opt-out-switch: 2026-11-19 a restriction, the feature stays ON unless set (class on); docs/ops/FEATURE-SWITCHES.md
  if (process.env[ENV_NO_ARTIFACTS] === '1') return true;
  return Boolean(config && typeof config.get === 'function' && config.get('reporting.noArtifacts') === true);
}

/**
 * The reports directory, created, ready to write — or null when artifacts
 * are off. Every report writer calls this instead of `mkdirSync` on a join
 * of its own, so `--report-dir` and `--no-artifacts` reach it by
 * construction.
 *
 * @param {{ get(key: string): any, projectRoot: string } | string} configOrRoot
 * @returns {string | null}
 */
function writableReportDir(configOrRoot) {
  if (artifactsDisabled(isConfig(configOrRoot) ? configOrRoot : undefined)) return null;
  const dir = resolveReportDir(configOrRoot);
  const explicit = isExplicitReportDir(configOrRoot);
  if (!explicit && isExistingDirUnwritable(dir, os.tmpdir())) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch (err) {
    if (explicit || !isReadOnlyError(err)) throw err;
    const root = isConfig(configOrRoot) ? configOrRoot.projectRoot : String(configOrRoot || process.cwd());
    const fallback = path.join(fallbackArtifactRoot(artifactBase(root)), 'reports');
    if (fallback !== dir && !isExistingDirUnwritable(fallback, os.tmpdir())) {
      try {
        fs.mkdirSync(fallback, { recursive: true });
        return fallback;
      } catch (err2) {
        if (!isReadOnlyError(err2)) throw err2;
      }
    }
    return null;
  }
}

/**
 * Policy for a long-lived embedder that scans checkouts it does not own
 * (the MCP server): write NOTHING into them. Artifacts are switched off for
 * the process unless the operator named an ABSOLUTE `GATETEST_REPORT_DIR`
 * (and did not also ask for no artifacts) — a relative one would resolve
 * inside each scanned checkout, so it is dropped. Mutates the env it is given (the process env by default) and
 * says what it decided, so the server can print it.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ mode: 'report-dir', dir: string } | { mode: 'none', droppedRelative?: string }}
 */
function applyEmbedderArtifactPolicy(env = process.env) {
  const dir = env[ENV_REPORT_DIR];
  if (env[ENV_NO_ARTIFACTS] !== '1' && dir && path.isAbsolute(dir)) {
    return { mode: 'report-dir', dir };
  }
  const decision = { mode: 'none' };
  if (dir) {
    delete env[ENV_REPORT_DIR];
    decision.droppedRelative = dir;
  }
  env[ENV_NO_ARTIFACTS] = '1';
  return decision;
}

/**
 * Where visual-regression baselines are READ from and where a run may WRITE
 * (new baselines, and the per-run `current/` and `diff/` PNGs). The one
 * definition both the visualRegression module and the `get_visual_diff` MCP
 * tool resolve through (independent review of move 17, 2026-10-16: the tool
 * hardcoded `<project>/.gatetest/visual-baselines`, so under
 * `GATETEST_REPORT_DIR` it told the user "no baselines found" about a
 * regression the module had just recorded in `<report-dir>/visual-baselines`).
 *
 * `baselineDir` is the committed input (`modules.visualRegression.baselineDir`
 * or `<project>/.gatetest/visual-baselines`); it never moves. `artifactDir` is
 * the same directory by default and `<report-dir>/visual-baselines` when a
 * report dir was named. A reader looks for a baseline in BOTH (committed one
 * first, as the module compares), and for `current/` and `diff/` in
 * `artifactDir` only. Whether those exist at all is `artifactsDisabled()`.
 *
 * @param {string} projectRoot
 * @param {{ baselineDir?: string }} [moduleCfg]
 * @returns {{ baselineDir: string, artifactDir: string }}
 */
function resolveVisualStorage(projectRoot, moduleCfg) {
  const baselineDir = (moduleCfg && moduleCfg.baselineDir) || path.join(projectRoot, DEFAULT_ROOT_DIR, 'visual-baselines');
  const artifactDir = process.env[ENV_REPORT_DIR]
    ? path.join(resolveMemoryRoot(projectRoot), 'visual-baselines')
    : baselineDir;
  return { baselineDir, artifactDir };
}

/**
 * The JSON report every run writes last — the one a parent process reads
 * back. An alias of `REPORT_FILE_NAMES.latestJson` (the one definition of
 * the name), kept for the readers that hold only this constant.
 */
const LATEST_JSON_REPORT = REPORT_FILE_NAMES.latestJson;

/**
 * A report dir that belongs to ONE child scan whose JSON report the parent
 * process reads back (the webhook server, the reliability corpus adapter).
 *
 * Why (independent review of move 17, 2026-10-16): both parents spawned the
 * CLI without `--report-dir` and then looked for the report through the
 * AMBIENT `GATETEST_REPORT_DIR`. With an absolute dir in the server env,
 * concurrent scans for different customers all wrote one
 * `gatetest-report-latest.json`, so one customer's verdict could be posted
 * on another customer's PR. A fresh `mkdtemp` dir, passed as an explicit
 * flag (which beats the env in `bin/gatetest.js`), cannot be shared. The
 * child's `GATETEST_NO_ARTIFACTS` is pinned off, because the parent needs
 * the report and the dir is in the OS temp dir, never the checkout.
 *
 * @param {string} label short, fixed, caller-chosen (never request input)
 * @returns {{ dir: string, args: string[], env: Record<string, string>, latestReport: string, cleanup(): void }}
 */
function isolatedChildReport(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gatetest-${label}-report-`));
  return {
    dir,
    args: ['--report-dir', dir],
    env: { [ENV_NO_ARTIFACTS]: '0' },
    latestReport: path.join(dir, LATEST_JSON_REPORT),
    cleanup() {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* error-ok — a temp dir the OS reaps; the verdict is already read */ }
    },
  };
}

module.exports = {
  DEFAULT_REPORT_DIR,
  DEFAULT_ROOT_DIR,
  REPORT_FILE_NAMES,
  defaultReportPath,
  isGateTestOutputFile,
  configuredReportDirRel,
  ENV_REPORT_DIR,
  ENV_NO_ARTIFACTS,
  LATEST_JSON_REPORT,
  isolatedChildReport,
  resolveReportDir,
  hasExplicitReportDir,
  resolveMemoryRoot,
  resolveCommittedRoot,
  resolveSeededRead,
  resolveVisualStorage,
  artifactsDisabled,
  writableReportDir,
  isReadOnlyError,
  isExistingDirUnwritable,
  fallbackArtifactRoot,
  applyEmbedderArtifactPolicy,
};
