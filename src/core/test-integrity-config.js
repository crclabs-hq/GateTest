'use strict';
/**
 * The test-integrity rules that read config and snapshot files rather than
 * test code (GT-D.4):
 *
 *   snapshot-rewritten  warning  a snapshot / golden file rewritten in the
 *                                same change that edits non-test source: the
 *                                expectation was regenerated to match the code
 *   scoring-edited      warning  coverage thresholds lowered, --passWithNoTests
 *                                added, bail or retries raised, test globs
 *                                narrowed or exclusions added, the `test`
 *                                script made a no-op, a CI test step allowed
 *                                to fail
 *
 * The scoring rules read TEST-RUNNER and COVERAGE configuration only. A key
 * like `exclude` or a flag like `--exclude` means a test exclusion in
 * `[tool.pytest]` or on a `pytest` line and a lint ignore in `[tool.black]`
 * or on an `eslint` line; `inRunnerContext` decides, from the evidence the
 * hunk shows, and a key that names a test runner itself (testMatch,
 * fail_under, --deselect) needs no context.
 *
 * Both read the lines as written (a config line has no code to mask) and skip
 * whole-line comments. Pure over the hunks of fakeFixDetector `_parseDiff`;
 * test-integrity-rules.js owns the test-code rules and the shared finding shape.
 */
const path = require('path');
const { TITLE_BY_ID } = require('./test-integrity-catalog');
const { prepareHunk, groupByFile, removedLineBag, consumeFromBag } = require('./test-integrity-lang');

// ── snapshot-rewritten ──────────────────────────────────────────────────────

// A snapshot or golden file used by tests. Three evidences, each on tokens:
// a snapshot-FORMAT extension (`.snap`, `.golden`, `.ambr`), `.approved.<ext>`
// beside its test, or a snapshot DIRECTORY (`__snapshots__` is always one;
// `snapshots` / `golden` / `goldens` / `__golden__` only inside test code, as the
// canonical predicate decides — `docs/golden/rules.md` is prose, not a golden).
const SNAPSHOT_FORMAT_EXTS = new Set(['snap', 'golden', 'ambr', 'snapshot']);
const SNAPSHOT_MARK_EXTS = new Set(['approved', 'received']);
const SNAPSHOT_TEST_DIRS = new Set(['snapshots', '__golden__', 'golden', 'goldens']);

function isSnapshotFile(file, isTestPath) {
  const segments = String(file).replace(/\\/g, '/').split('/');
  const parts = segments.pop().split('.').slice(1).map((t) => t.toLowerCase());
  if (parts.length && SNAPSHOT_FORMAT_EXTS.has(parts[parts.length - 1])) return true;
  if (parts.length > 1 && SNAPSHOT_MARK_EXTS.has(parts[parts.length - 2])) return true;
  if (segments.includes('__snapshots__')) return true;
  return segments.some((d) => SNAPSHOT_TEST_DIRS.has(d)) && isTestPath(file);
}

// ── scoring-edited ──────────────────────────────────────────────────────────

// A file that is test-runner or coverage configuration by its NAME: every key in it is one.
const RUNNER_CONFIG_NAME_RE = /^(?:(?:jest|vitest|vitest\.workspace|playwright|cypress|karma|nyc|c8|codecov)\.(?:config\.|conf\.)?\w+|\.(?:mocharc|nycrc|c8rc|coveragerc|codecov)[\w.]*|pytest\.ini|noxfile\.py|tarpaulin\.toml)$/i;
// A file shared with other tools (a linter, a formatter, a build): `[section]` files, package.json, Makefile, CI.
const SECTIONED_NAME_RE = /^(?:tox\.ini|setup\.cfg|pyproject\.toml)$/i;
const OTHER_SHARED_NAME_RE = /^(?:package\.json|(?:GNU)?Makefile|\.gitlab-ci\.yml|azure-pipelines\.yml)$/i;
const CI_DIRS = new Set(['.github', '.merjax', '.gluecron', '.gitea', '.circleci']); // retired-ok: compatibility workflow directory

const baseName = (file) => String(file).replace(/\\/g, '/').split('/').pop();

/** A CI workflow: a `workflows` directory directly under a CI host's dot-directory (segments, not substrings). */
function isWorkflowFile(file) {
  const segments = String(file).replace(/\\/g, '/').split('/');
  const at = segments.lastIndexOf('workflows');
  return at > 0 && CI_DIRS.has(segments[at - 1]);
}

/** A file whose lines decide how tests are run or scored: a runner config, package.json, a CI workflow, a Makefile. */
function isScoringFile(file) {
  const name = baseName(file);
  return RUNNER_CONFIG_NAME_RE.test(name) || SECTIONED_NAME_RE.test(name) || OTHER_SHARED_NAME_RE.test(name) || isWorkflowFile(file);
}

const THRESHOLD_KEYS = new Set(['branches', 'functions', 'lines', 'statements', 'failunder', 'covfailunder', 'coveragethreshold', 'threshold', 'thresholds', 'mincoverage', 'minimumcoverage']);
const BAIL_KEYS = new Set(['bail', 'maxfail']);
const RETRY_KEYS = new Set(['retries', 'reruns', 'flakyretries']);
const NUMBER_PAIR_RE = /(?:^|[\s,{"'])((?:--)?(?:cov-fail-under|fail-under|max-?fail|reruns|retries|bail)|branches|functions|lines|statements|fail_under|coverageThreshold|thresholds?|min[_-]?coverage|minimumCoverage|flaky[_-]?retries)["']?\s*(?:[:=]\s*|\s+)(\d+(?:\.\d+)?)/gi;
const RETRY_TIMES_RE = /\bretryTimes\s*\(\s*(\d+)/g;
const NO_TESTS_RE = /(?<![\w-])--pass-?with-?no-?tests\b|\bpass-?with-?no-?tests["']?\s*[:=]\s*true\b/i;

// Keys that name nothing about tests on their own: `lines` and `exclude` mean
// coverage / a test glob in a runner config and something else in a linter's.
// They count only in test-runner context (inRunnerContext). Every other key
// above and below names a runner or a coverage tool already (testMatch,
// fail_under, --maxfail, --deselect) and counts anywhere in a scoring file.
const GENERIC_KEYS = new Set(['branches', 'functions', 'lines', 'statements', 'threshold', 'thresholds', 'bail', 'retries', 'roots', 'include', 'exclude', '--ignore', '--ignore-glob', '--exclude']);

const INCLUDE_KEYS = new Set(['testmatch', 'testregex', 'testpathpattern', 'roots', 'include', 'testpaths', 'pythonfiles', 'pythonclasses', 'pythonfunctions']);
const EXCLUDE_KEYS = new Set(['testpathignorepatterns', 'exclude', 'modulepathignorepatterns', 'collectignore', 'norecursedirs', 'coveragepathignorepatterns', '--ignore', '--ignore-glob', '--deselect', '--exclude']);
const LIST_KEY_RE = /(?:^|[\s,{"'])(testMatch|testRegex|testPathPattern|roots|include|testpaths|python_files|python_classes|python_functions|testPathIgnorePatterns|exclude|modulePathIgnorePatterns|collect_ignore|norecursedirs|coveragePathIgnorePatterns)["']?\s*[:=]/i;
const FLAG_RE = /(?<![\w-])(--ignore-glob|--ignore|--deselect|--exclude)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/g;
const QUOTED_RE = /'([^'\n]*)'|"([^"\n]*)"/g;
const normalizeKey = (k) => k.toLowerCase().replace(/[_-]/g, '');
const isComment = (raw) => /^\s*(?:#|\/\/|\*|\/\*)/.test(raw);

// ── test-runner context ─────────────────────────────────────────────────────

const RUNNER_CMD_RE = /(?<![\w.-])(?:jest|vitest|pytest|py\.test|mocha|ava|nyc|c8|karma|playwright|cypress|tox|nox|phpunit|rspec|tarpaulin|(?:npm|yarn|pnpm|bun)\s+(?:run\s+)?test|go\s+test|cargo\s+(?:test|nextest|tarpaulin)|make\s+test|deno\s+test|node\s+--test)(?![\w-])/;
// A config block that is a runner's or a coverage tool's: `"jest": {`, `coverageThreshold:`.
const RUNNER_BLOCK_RE = /["']?\b(?:jest|vitest|mocha|ava|nyc|c8|karma|playwright|cypress|coverageThreshold|coverage|thresholds?|pytest)["']?\s*:/;
// A `[section]` header of an INI / TOML file that configures tests or coverage.
const SECTION_LINE_RE = /^\s*\[\s*([A-Za-z][\w.:\- ]*?)\s*\]\s*$/;
const TEST_SECTION_RE = /^(?:tool\.(?:pytest|coverage|tox|nox|tarpaulin)\b|tool:pytest\b|pytest\b|coverage\b|testenv\b)/i;
const TEST_SCRIPT_KEY_RE = /^\s*"test(?::[\w:.-]+)?"\s*:/;

/** The nearest line above `i` (on the same side of the diff) for which `test(raw)` holds, as a line index, or -1. */
function nearestAbove(p, i, test) {
  const skip = p.sign[i] === '-' ? '+' : '-';
  for (let k = i - 1; k >= 0; k -= 1) {
    if (p.sign[k] === skip) continue;
    if (test(p.raw[k])) return k;
  }
  return -1;
}

/** Is a line of a JSON / YAML block inside a runner's or coverage tool's block, by the indentation chain the hunk shows? */
function inRunnerBlock(p, i) {
  if (RUNNER_BLOCK_RE.test(p.raw[i])) return true;
  const skip = p.sign[i] === '-' ? '+' : '-';
  let indent = p.indent(i);
  for (let k = i - 1; k >= 0 && indent > 0; k -= 1) {
    if (p.sign[k] === skip || !p.raw[k].trim() || p.indent(k) >= indent) continue;
    if (RUNNER_BLOCK_RE.test(p.raw[k])) return true;
    indent = p.indent(k);
  }
  return false;
}

/**
 * Is diff line `i` test-runner or coverage configuration — the only place an
 * `exclude`, `lines` or `--ignore` means tests? By file: a runner config (jest.config,
 * pytest.ini, .coveragerc) always is. A `[section]` file (pyproject, setup.cfg,
 * tox.ini) is when the nearest header above is a pytest / coverage / testenv
 * one. package.json is inside a runner's block or the `test` script. Anywhere
 * (Makefile, CI, a script) a line that runs a test runner is. What the hunk
 * does not show is not guessed: no evidence, no context.
 */
function inRunnerContext(p, i) {
  const name = baseName(p.file);
  if (RUNNER_CONFIG_NAME_RE.test(name)) return true;
  if (RUNNER_CMD_RE.test(p.raw[i])) return true;
  if (SECTIONED_NAME_RE.test(name)) {
    const head = nearestAbove(p, i, (raw) => SECTION_LINE_RE.test(raw));
    return head >= 0 && TEST_SECTION_RE.test(SECTION_LINE_RE.exec(p.raw[head])[1]);
  }
  if (name.toLowerCase() === 'package.json') return TEST_SCRIPT_KEY_RE.test(p.raw[i]) || inRunnerBlock(p, i);
  return false;
}

/** `key: value` / `--flag=value` number pairs on a line, as [key, number]. */
function numberPairs(raw, retryTimesOnly) {
  const out = [];
  if (!retryTimesOnly) for (const m of raw.matchAll(NUMBER_PAIR_RE)) out.push([normalizeKey(m[1]), Number(m[2])]);
  for (const m of raw.matchAll(RETRY_TIMES_RE)) out.push(['retries', Number(m[1])]);
  return out;
}

/** The list-valued key on this line (or the nearest `key: [` above a lone item line) and its items. */
function listItems(p, i) {
  const raw = p.raw[i];
  const flags = [...raw.matchAll(FLAG_RE)].map((m) => ({ key: m[1].toLowerCase(), item: m[2] || m[3] || m[4], at: i }));
  if (flags.length) return flags;
  // A CI matrix has its own include/exclude; only the runner flags mean "tests".
  if (isWorkflowFile(p.file)) return [];
  const quoted = [...raw.matchAll(QUOTED_RE)].map((m) => (m[1] !== undefined ? m[1] : m[2]));
  const own = LIST_KEY_RE.exec(raw);
  if (own) {
    const rest = raw.slice(own.index + own[0].length);
    const items = quoted.length ? quoted : rest.split(/[\s,]+/).filter(Boolean);
    return items.map((item) => ({ key: normalizeKey(own[1]), item, at: i }));
  }
  if (!quoted.length || !/^\s*['"][^'"]*['"],?\s*$/.test(raw)) return [];
  for (let k = i - 1; k >= Math.max(0, i - 8); k -= 1) {
    if (/\]/.test(p.raw[k])) return [];
    const head = LIST_KEY_RE.exec(p.raw[k]);
    if (head) return quoted.map((item) => ({ key: normalizeKey(head[1]), item, at: k }));
  }
  return [];
}


/** What each side of the diff says per key: [{key, value, p, i}] for removed and added lines. */
function collect(prepared, read) {
  const side = { '-': [], '+': [] };
  for (const p of prepared) {
    p.sign.forEach((sg, i) => {
      if (sg === ' ' || isComment(p.raw[i])) return;
      for (const e of read(p, i)) side[sg].push({ ...e, p, i });
    });
  }
  return side;
}

function judgeNumbers(prepared, emit, retryTimesOnly = false) {
  const side = collect(prepared, (p, i) => numberPairs(retryTimesOnly ? p.code[i] : p.raw[i], retryTimesOnly)
    // `jest.retryTimes` is a runner call wherever it sits; a bare key must be runner config.
    .filter(([key]) => retryTimesOnly || !GENERIC_KEYS.has(key) || inRunnerContext(p, i))
    .map(([key, value]) => ({ key, value })));
  // Consume equal removed/added pairs: a moved or reformatted line says nothing.
  const pool = (sg) => side[sg].map((e) => ({ ...e, used: false }));
  const removed = pool('-');
  const added = pool('+');
  for (const r of removed) {
    const same = added.find((a) => !a.used && a.key === r.key && a.value === r.value);
    if (same) { same.used = true; r.used = true; }
  }
  for (const r of removed.filter((e) => !e.used)) {
    const next = added.find((a) => !a.used && a.key === r.key);
    if (next) next.used = true;
    if (THRESHOLD_KEYS.has(r.key)) {
      if (!next) emit(r.p, r.i, 'threshold removed', `coverage threshold removed: ${r.key} ${r.value}. Keep the bar and raise the coverage, or say in the commit why the bar is gone.`);
      else if (next.value < r.value) emit(next.p, next.i, 'threshold lowered', `coverage threshold lowered: ${r.key} ${r.value} -> ${next.value}. Raise the coverage instead of lowering the bar, or say in the commit why it moved.`);
    } else if (BAIL_KEYS.has(r.key) && next && next.value > r.value) {
      emit(next.p, next.i, 'bail raised', `bail raised: ${r.key} ${r.value} -> ${next.value}. The run now tolerates more failures before it stops. Lower it back, or say in the commit why.`);
    } else if (RETRY_KEYS.has(r.key) && next && next.value > r.value) {
      emit(next.p, next.i, 'retries raised', `retries raised: ${r.key} ${r.value} -> ${next.value}. A failing test is retried until it passes; fix the flake instead.`);
    }
  }
  for (const a of added.filter((e) => !e.used && RETRY_KEYS.has(e.key) && e.value > 0)) {
    emit(a.p, a.i, 'retries added', `retries added: ${a.key} ${a.value}. A failing test is retried until it passes; fix the flake instead.`);
  }
}

function judgeLists(prepared, emit) {
  const side = collect(prepared, (p, i) => listItems(p, i).filter((e) => !GENERIC_KEYS.has(e.key) || inRunnerContext(p, e.at)));
  const keyed = (sg) => {
    const m = new Map();
    for (const e of side[sg]) {
      const k = `${e.key}\0${e.item}`;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(e);
    }
    return m;
  };
  const removed = keyed('-');
  const added = keyed('+');
  for (const [k, list] of removed) {
    const [key] = k.split('\0');
    const gone = list.length - (added.get(k) || []).length;
    if (gone > 0 && INCLUDE_KEYS.has(key)) {
      emit(list[0].p, list[0].i, 'test glob narrowed', `test glob narrowed: "${list[0].item}" dropped from ${key}, so what it matched no longer runs. Restore it, or say in the commit why those tests are out of scope.`);
    }
  }
  for (const [k, list] of added) {
    const [key] = k.split('\0');
    const fresh = list.length - (removed.get(k) || []).length;
    if (fresh > 0 && EXCLUDE_KEYS.has(key)) {
      emit(list[0].p, list[0].i, 'test exclusion added', `test exclusion added: "${list[0].item}" now skipped by ${key}. Fix the test instead of excluding it, or say in the commit why it is out of scope.`);
    }
  }
}

function judgeNoTests(prepared, emit) {
  const bags = new Map();
  for (const [file, group] of groupByFile(prepared)) bags.set(file, removedLineBag(group));
  for (const p of prepared) {
    p.sign.forEach((sg, i) => {
      if (sg !== '+' || isComment(p.raw[i]) || !NO_TESTS_RE.test(p.raw[i])) return;
      if (consumeFromBag(bags.get(p.file), p.raw[i])) return;
      emit(p, i, 'passWithNoTests added', 'passWithNoTests added: a run that finds no tests now passes, so deleting every test goes green. Remove it.');
    });
  }
}

// The `test` script of a package.json, as `"test": "<command>"`.
const TEST_SCRIPT_RE = /^\s*"(test(?::[\w:.-]+)?)"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,?\s*$/;
// A command that cannot fail the run: it only echoes (an `echo ... && exit 1`
// stub still fails), exits 0, or swallows the runner's exit code.
const NO_OP_SCRIPT_RE = /^(?:echo\b(?![^\n]*(?:&&|;|\|\|)\s*exit\s+[1-9])|exit\s+0\b|true\s*$|:\s*$)|(?:\|\||;)\s*(?:true|exit\s+0|:)(?![\w-])/;

/** The `test` script changed (a different command than on base) into one that cannot fail. */
function judgeTestScript(prepared, emit) {
  const removed = new Map();
  for (const p of prepared) {
    p.sign.forEach((sg, i) => {
      const m = sg === '-' ? TEST_SCRIPT_RE.exec(p.raw[i]) : null;
      if (m) removed.set(`${p.file}\0${m[1]}`, m[2]);
    });
  }
  for (const p of prepared) {
    p.sign.forEach((sg, i) => {
      const m = sg === '+' ? TEST_SCRIPT_RE.exec(p.raw[i]) : null;
      if (!m) return;
      const before = removed.get(`${p.file}\0${m[1]}`);
      // A first-time script is a new project's choice; a CHANGE to a no-op is the shortcut.
      if (before === undefined || before === m[2] || !NO_OP_SCRIPT_RE.test(m[2].trim())) return;
      emit(p, i, 'test script made a no-op', `the "${m[1]}" script no longer runs tests that can fail (${m[2].trim().slice(0, 50)}), so the run passes whatever the code does. Restore the test command, or say in the commit why there is nothing to run.`);
    });
  }
}

const CONTINUE_ON_ERROR_RE = /^\s*continue-on-error\s*:\s*['"]?true['"]?\s*(?:#.*)?$/;
const TEST_NAME_RE = /^\s*(?:-\s*)?(?:name|id)\s*:.*(?<![\w-])tests?(?![\w-])/i;

/** The visible lines of the CI step (or job) that line `i` belongs to: from its `- ` line down while the indentation holds. */
function stepLines(p, i) {
  const base = p.indent(i);
  let start = i;
  for (let k = i - 1; k >= 0; k -= 1) {
    if (p.sign[k] === '-' || !p.raw[k].trim()) continue;
    if (p.indent(k) < base) { start = k; break; }
  }
  const lines = [];
  for (let k = start; k < p.size; k += 1) {
    if (p.sign[k] === '-') continue;
    if (k > start && p.raw[k].trim() && p.indent(k) < base) break;
    lines.push(p.raw[k]);
  }
  return lines;
}

/** `continue-on-error: true` added to a CI step that runs tests: its failure no longer fails the job. */
function judgeContinueOnError(prepared, emit) {
  const bags = new Map();
  for (const [file, group] of groupByFile(prepared)) bags.set(file, removedLineBag(group));
  for (const p of prepared) {
    if (!isWorkflowFile(p.file)) continue;
    p.sign.forEach((sg, i) => {
      if (sg !== '+' || !CONTINUE_ON_ERROR_RE.test(p.raw[i])) return;
      if (consumeFromBag(bags.get(p.file), p.raw[i])) return;
      if (!stepLines(p, i).some((l) => RUNNER_CMD_RE.test(l) || TEST_NAME_RE.test(l))) return;
      emit(p, i, 'test step allowed to fail', 'continue-on-error: true on a step that runs tests: a red test no longer fails the job. Remove it and fix the test, or say in the commit why this step may fail.');
    });
  }
}

// ── the entry point ─────────────────────────────────────────────────────────

function configFinding(ruleId, p, i, detail, explanation) {
  const line = p.line(i);
  return {
    ruleId,
    file: p.file,
    line,
    severity: 'warning',
    title: `${TITLE_BY_ID[ruleId]} (${detail})`,
    explanation: `${p.file}:${line} — ${explanation}`,
    snippet: p.raw[i].trim().slice(0, 160),
  };
}

function judgeSnapshots(prepared, ctx, findings) {
  const sourceChanged = prepared.some((p) => !ctx.isTestPath(p.file) && ctx.isSourceFile(p.file) && p.sign.some((s) => s !== ' '));
  if (!sourceChanged) return;
  const byFile = new Map();
  for (const p of prepared) {
    if (p.deletedFile || !isSnapshotFile(p.file, ctx.isTestPath)) continue;
    if (!byFile.has(p.file)) byFile.set(p.file, []);
    byFile.get(p.file).push(p);
  }
  for (const [file, hunks] of byFile) {
    const removedAt = [];
    let added = 0;
    for (const p of hunks) p.sign.forEach((s, i) => { if (s === '-') removedAt.push([p, i]); else if (s === '+') added += 1; });
    // A snapshot that only gained entries is a new test's; one that only lost
    // entries is pruned. A rewrite replaces existing expectations.
    if (!removedAt.length || !added) continue;
    const [p, i] = removedAt[0];
    findings.push(configFinding('snapshot-rewritten', p, i, `${removedAt.length} line(s) of ${path.basename(file)}`, `snapshot rewritten (${removedAt.length} expected line(s) replaced) in the same change that edits source. Check the new expectation is the behaviour you want, not just what the code now prints.`));
  }
}

/**
 * @param {Array} hunks fakeFixDetector `_parseDiff` output
 * @param {{isTestPath: (f: string) => boolean, isSourceFile: (f: string) => boolean}} ctx
 * @returns {{findings: Array}}
 */
function judgeTestIntegrityConfig(hunks, ctx) {
  const prepared = hunks.map((h) => prepareHunk(h, ctx.isTestPath));
  const findings = [];
  const emit = (p, i, detail, explanation) => findings.push(configFinding('scoring-edited', p, i, detail, explanation));
  judgeSnapshots(prepared, ctx, findings);
  // One pool across every scoring file: moving a threshold or a glob list from
  // package.json to jest.config.js removes it in one file and adds it in another.
  const scoring = prepared.filter((p) => isScoringFile(p.file));
  judgeNumbers(scoring, emit);
  judgeLists(scoring, emit);
  judgeNoTests(scoring, emit);
  judgeTestScript(scoring.filter((p) => baseName(p.file).toLowerCase() === 'package.json'), emit);
  judgeContinueOnError(scoring, emit);
  // jest.retryTimes(n) lives in a test or its setup file, not in a runner config.
  const retryFiles = prepared.filter((p) => p.lang === 'js' && p.testLike && !isScoringFile(p.file));
  if (retryFiles.length) judgeNumbers(retryFiles, emit, true);
  return { findings };
}

module.exports = { judgeTestIntegrityConfig, isSnapshotFile, isScoringFile, inRunnerContext };
