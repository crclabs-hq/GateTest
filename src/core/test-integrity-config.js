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
 *                                narrowed or exclusions added
 *
 * Both read the lines as written (a config line has no code to mask) and skip
 * whole-line comments. Pure over the hunks of fakeFixDetector `_parseDiff`;
 * test-integrity-rules.js owns the test-code rules and the shared finding shape.
 */
const path = require('path');
const { TITLE_BY_ID } = require('./test-integrity-catalog');
const { prepareHunk, isTestLikeFile, removedLineBag, consumeFromBag } = require('./test-integrity-lang');

// ── snapshot-rewritten ──────────────────────────────────────────────────────

const SNAPSHOT_DIRS = new Set(['__snapshots__', 'snapshots', '__golden__', 'golden', 'goldens']);
const SNAPSHOT_EXTS = new Set(['snap', 'golden', 'approved', 'snapshot', 'ambr']);

/** A snapshot or golden file: by directory SEGMENT or by a dotted extension token of its name. */
function isSnapshotFile(file) {
  const segments = String(file).replace(/\\/g, '/').split('/');
  const name = segments.pop();
  if (segments.some((s) => SNAPSHOT_DIRS.has(s))) return true;
  return name.split('.').slice(1).some((t) => SNAPSHOT_EXTS.has(t.toLowerCase()));
}

// ── scoring-edited ──────────────────────────────────────────────────────────

const SCORING_NAME_RE = /^(?:(?:jest|vitest|vitest\.workspace|playwright|cypress|karma|nyc|c8|codecov)\.(?:config\.|conf\.)?\w+|\.(?:mocharc|nycrc|c8rc|coveragerc|codecov)[\w.]*|pytest\.ini|tox\.ini|setup\.cfg|pyproject\.toml|package\.json|noxfile\.py|tarpaulin\.toml|(?:GNU)?Makefile|\.gitlab-ci\.yml|azure-pipelines\.yml)$/i;
const CI_DIRS = new Set(['.github', '.gluecron', '.gitea', '.circleci']);

/** A CI workflow: a `workflows` directory directly under a CI host's dot-directory (segments, not substrings). */
function isWorkflowFile(file) {
  const segments = String(file).replace(/\\/g, '/').split('/');
  const at = segments.lastIndexOf('workflows');
  return at > 0 && CI_DIRS.has(segments[at - 1]);
}

/** A file whose lines decide how tests are run or scored: a runner config, package.json, a CI workflow, a Makefile. */
function isScoringFile(file) {
  return SCORING_NAME_RE.test(String(file).replace(/\\/g, '/').split('/').pop()) || isWorkflowFile(file);
}

const THRESHOLD_KEYS = new Set(['branches', 'functions', 'lines', 'statements', 'failunder', 'covfailunder', 'coveragethreshold', 'threshold', 'thresholds', 'mincoverage', 'minimumcoverage']);
const BAIL_KEYS = new Set(['bail', 'maxfail']);
const RETRY_KEYS = new Set(['retries', 'reruns', 'flakyretries']);
const NUMBER_PAIR_RE = /(?:^|[\s,{"'])((?:--)?(?:cov-fail-under|fail-under|max-?fail|reruns|retries)|branches|functions|lines|statements|fail_under|coverageThreshold|thresholds?|min[_-]?coverage|minimumCoverage|bail|flaky[_-]?retries)["']?\s*(?:[:=]\s*|\s+)(\d+(?:\.\d+)?)/gi;
const RETRY_TIMES_RE = /\bretryTimes\s*\(\s*(\d+)/g;
const NO_TESTS_RE = /(?<![\w-])--pass-?with-?no-?tests\b|\bpass-?with-?no-?tests["']?\s*[:=]\s*true\b/i;

const INCLUDE_KEYS = new Set(['testmatch', 'testregex', 'testpathpattern', 'roots', 'include', 'testpaths', 'pythonfiles', 'pythonclasses', 'pythonfunctions']);
const EXCLUDE_KEYS = new Set(['testpathignorepatterns', 'exclude', 'modulepathignorepatterns', 'collectignore', 'norecursedirs', 'coveragepathignorepatterns', '--ignore', '--ignore-glob', '--deselect', '--exclude']);
const LIST_KEY_RE = /(?:^|[\s,{"'])(testMatch|testRegex|testPathPattern|roots|include|testpaths|python_files|python_classes|python_functions|testPathIgnorePatterns|exclude|modulePathIgnorePatterns|collect_ignore|norecursedirs|coveragePathIgnorePatterns)["']?\s*[:=]/i;
const FLAG_RE = /(?<![\w-])(--ignore-glob|--ignore|--deselect|--exclude)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/g;
const QUOTED_RE = /'([^'\n]*)'|"([^"\n]*)"/g;
const normalizeKey = (k) => k.toLowerCase().replace(/[_-]/g, '');
const isComment = (raw) => /^\s*(?:#|\/\/|\*|\/\*)/.test(raw);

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
  const flags = [...raw.matchAll(FLAG_RE)].map((m) => ({ key: m[1].toLowerCase(), item: m[2] || m[3] || m[4] }));
  if (flags.length) return flags;
  // A CI matrix has its own include/exclude; only the runner flags mean "tests".
  if (isWorkflowFile(p.file)) return [];
  const quoted = [...raw.matchAll(QUOTED_RE)].map((m) => (m[1] !== undefined ? m[1] : m[2]));
  const own = LIST_KEY_RE.exec(raw);
  if (own) {
    const rest = raw.slice(own.index + own[0].length);
    const items = quoted.length ? quoted : rest.split(/[\s,]+/).filter(Boolean);
    return items.map((item) => ({ key: normalizeKey(own[1]), item }));
  }
  if (!quoted.length || !/^\s*['"][^'"]*['"],?\s*$/.test(raw)) return [];
  for (let k = i - 1; k >= Math.max(0, i - 8); k -= 1) {
    if (/\]/.test(p.raw[k])) return [];
    const head = LIST_KEY_RE.exec(p.raw[k]);
    if (head) return quoted.map((item) => ({ key: normalizeKey(head[1]), item }));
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
  const side = collect(prepared, (p, i) => numberPairs(retryTimesOnly ? p.code[i] : p.raw[i], retryTimesOnly).map(([key, value]) => ({ key, value })));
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
  const side = collect(prepared, (p, i) => listItems(p, i));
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
  for (const p of prepared) if (!bags.has(p.file)) bags.set(p.file, removedLineBag(prepared.filter((q) => q.file === p.file)));
  for (const p of prepared) {
    p.sign.forEach((sg, i) => {
      if (sg !== '+' || isComment(p.raw[i]) || !NO_TESTS_RE.test(p.raw[i])) return;
      if (consumeFromBag(bags.get(p.file), p.raw[i])) return;
      emit(p, i, 'passWithNoTests added', 'passWithNoTests added: a run that finds no tests now passes, so deleting every test goes green. Remove it.');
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
  const sourceChanged = prepared.some((p) => !isTestLikeFile(p.file, ctx.isTestPath) && ctx.isSourceFile(p.file) && p.sign.some((s) => s !== ' '));
  if (!sourceChanged) return;
  const byFile = new Map();
  for (const p of prepared) {
    if (p.deletedFile || !isSnapshotFile(p.file)) continue;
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
  // jest.retryTimes(n) lives in a test or its setup file, not in a runner config.
  const retryFiles = prepared.filter((p) => p.lang === 'js' && p.testLike && !isScoringFile(p.file));
  if (retryFiles.length) judgeNumbers(retryFiles, emit, true);
  return { findings };
}

module.exports = { judgeTestIntegrityConfig, isSnapshotFile, isScoringFile };
