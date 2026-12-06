'use strict';
/**
 * Canonical "is this test/fixture code?" pattern — the union of the 6
 * drifted copies it replaces. Forward slashes only; `_isTestPath()` owns
 * normalising the input, so callers must go through it rather than testing
 * this directly (that omission is the Windows bug it was built to fix).
 *
 * Three branches: a directory segment anywhere in the path, a conventional
 * `.test.<ext>` / `.spec.<ext>` suffix, or a Python runner basename.
 * Language list covers the runtimes GateTest scans.
 */
// The definition lives in src/core so both layers read it: modules through
// `BaseModule._isTestPath` / `BaseModule.TEST_PATH_RE`, core (the dependency
// reachability walker) directly. tests/test-path-canonical.test.js is the
// guard: no other file may declare its own.
const TEST_PATH_RE =
  // `[a-z0-9]+[-_](?:tests?|specs?)` — django keeps its QUnit suite in
  // `js_tests/`, hono its runtime tests in `runtime-tests/`. A segment that
  // ENDS in a test word with a separator before it is a test dir; `contest`,
  // `latest`, `tester.js` have no separator and stay application code.
  //
  // `(?:test_[^/]*|[^/]*_test|tests|conftest)\.py` — the Python runners
  // find tests by BASENAME, not by suffix: pytest collects `test_*.py` and
  // `*_test.py` and loads `conftest.py` by name; Django's runner discovers
  // `test*.py`, so an app ships a single `tests.py` beside `views.py`. The
  // whole basename is matched at end-of-path (`[^/]*` cannot cross a
  // segment), and the loading rule is the same as the directory branch: a
  // test WORD with a separator (`_`) or nothing on the far side. `contest`,
  // `latest`, `attestation`, `testing`, `testcases`, `testutils` carry the
  // word inside an identifier and stay application code — django's
  // `django/test/testcases.py` is test-support code classified by its
  // `test/` directory, never by its name. Bare `test.py` is deliberately
  // NOT here: pytest does not collect it, and the two in the corpus are both
  // shipped code — `django/core/management/commands/test.py` IS the
  // `manage.py test` command, and `django/contrib/messages/test.py` is a
  // public assertion mixin. Matching it would silence checks on files that
  // exist precisely because they run tests, not because they are tests.
  //
  // `[^/]*_test\.go` — Go's tool finds tests by BASENAME too: `go test`
  // compiles every `<name>_test.go` beside the code it tests (there is no
  // `tests/` directory convention). Same end-of-path rule as the Python
  // basenames: `contest.go`, `latest.go`, `attest.go` carry the word inside an
  // identifier and stay application code; the whole basename must end in
  // `_test.go`. The test-integrity rules kept a private `_test.go` check
  // because this predicate did not know it (GT-D.4 review, 2026-10-27).
  //
  // `benchmarks?|bench` — a benchmark is the same KIND of code as a test: a
  // harness that measures the library and never ships (the engine already
  // said so twice — `HARNESS_DIR_RE` in scan-scope.js and `NOT_SHIPPED_RE`
  // in dependency-reachability.js — but this predicate, the one the
  // severity ladders read, did not). sindresorhus/got's `benchmark/index.ts`
  // sets `rejectUnauthorized: false` against its own local server four
  // times and was gate-BLOCKED on all four at confidence 1.0 (2026-09-14).
  //
  // `test[-_]?suites?` — a test SUITE directory is the same kind of code as
  // a tests directory: apollo-server ships its HTTP conformance suite as
  // `packages/integration-testsuite/`, and `httpSpecTests.ts` there passes
  // `csrfPrevention: false` to the server under test (the suite does not
  // send the preflight header on GETs). Read as application code it was a
  // gate-BLOCKING "CSRF protection disabled" at confidence 1.0 (corpus,
  // 2026-09-29). Same separator rule as the branch above: `testsuite`,
  // `test-suite`, `integration-testsuite` are harness; `testsuitebuilder.js`
  // is a file name, not a directory segment, and stays application code.
  //
  // `examples/` is deliberately NOT here, and neither is `docs/`. tRPC keeps
  // its real workspaces under `examples/*` — `tests/new-modules.test.js`
  // pins that trpcContract still reads a router there — and KI #77 recorded
  // why folding docs/ in would silence every module under it. Sample code
  // is a per-module judgement (claude-compliance makes it), not a harness.
  /(?:^|\/)(?:tests?|specs?|__tests__|__mocks__|e2e|fixtures?|stories|storybook|reliability-corpus|testdata|test[-_]?resources|test[-_]?suites?|benchmarks?|bench(?:es)?|[a-z0-9]+[-_](?:tests?|specs?|test[-_]?suites?))(?:\/|$)|\.(?:test|spec|stories|fixture|e2e)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts|py|rb|go|java|rs|php|kts?|swift)$|(?:^|\/)(?:(?:test_[^/]*|[^/]*_test|tests|conftest)\.py|[^/]*_test\.go|(?:test_[^/]*|[^/]*_tests?|tests)\.rs)$/i;

// Case-sensitive language conventions kept out of TEST_PATH_RE (whose `i` flag
// would turn `Contest.java`, `Latest.kt`, `Attest.swift`, `contest/` into
// tests): the capital `T` is the word boundary. Narrowly scoped so global
// `isTestPath()` never silences production code (`AnimationSpec.kt`,
// `src/pages/testResults/`, `src/features/ABTest/`, `src/routes/labTests/`):
//   - Java / Kotlin / Swift test classes: `*Test(s).java`, `*Test(s).kt(s)`,
//     `*Test(s).swift` (JUnit/Surefire, Kotest under test dirs, XCTest).
//   - Gradle / KMP source-set test dirs strictly under `src/`: `commonTest/`,
//     `androidTest/`, `jvmTest/`, `iosTest/`, `testFixtures/`, etc.
//   - Xcode test targets: top-level `<Target>Tests/`, `<Target>UITest(s)/`,
//     `UITesting/`, and named `<Name>.playground/` bundles (bare `.playground/`
//     and `playground/` stay out; `playground/` lives in HARNESS_CANDIDATES).
// Folded in from language-rules/java.js (GT-F.80), kotlin.js and swift.js (Doctrine §4).
const CASE_SENSITIVE_TEST_PATH_RE =
  /(?:^|\/)[^/]*Tests?\.(?:java|kts?|swift)$|(?:^|\/)src\/(?:(?:common|android(?:Unit|Instrumented)?|jvm|js|wasmJs|wasmWasi|native|desktop|(?:ios|macos|linux|mingw)(?:X64|Arm64|SimulatorArm64)?|apple|tvos|watchos|unit|integration|functional|instrumented|screenshot)Test|testFixtures)\/|^[A-Za-z0-9_-]+Tests\/|(?:^|\/)(?:UITesting|[A-Za-z0-9_-]+UITests?|[^/]+\.playground)\//;

// ---------------------------------------------------------------------------
// A root-level `integration/` directory is a harness only when the repo says
// so. fastify keeps `integration/server.js` beside `integration/test.sh`
// (which curls it); nest keeps `integration/<name>/e2e/*.spec.ts` under a
// `test:integration` script. But a path alone cannot tell that from an
// application whose production code lives in `integration/` (review of
// #6803: the bare `^integration/` word silenced auth-bypass and dropped
// secrets error -> warning for such an app). So the answer is read from the
// project, here, once: the directory counts when it HOLDS test-shaped files
// or runner config, or when a test script in the root package.json runs
// something under it. `src/integration/` and every other depth never count.
// ---------------------------------------------------------------------------
const HARNESS_CANDIDATES = ['integration', 'playground'];
const RUNNER_FILE_RE = /^(?:(?:test|tests|run[-_]?tests?|e2e)\.(?:sh|bash|js|mjs|cjs|ts|py|ps1)|[^/]*\.(?:test|spec|e2e-spec)\.[a-z]+|test_[^/]*\.py|[^/]*_test\.(?:py|go)|(?:jest|vitest|karma|playwright|cypress)[^/]*\.(?:config\.)?(?:js|cjs|mjs|ts|json)|jest-e2e\.json|\.mocharc[^/]*|docker-compose\.test\.ya?ml)$/i;
const HARNESS_WALK_DEPTH = 3;
const HARNESS_WALK_ENTRIES = 400;

function holdsTestShapedFiles(fs, path, dir) {
  let seen = 0;
  const walk = (d, depth) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      seen += 1;
      if (seen > HARNESS_WALK_ENTRIES) return false;
      if (e.isFile() && RUNNER_FILE_RE.test(e.name)) return true;
      if (e.isDirectory() && e.name !== 'node_modules' && depth < HARNESS_WALK_DEPTH && walk(path.join(d, e.name), depth + 1)) return true;
    }
    return false;
  };
  return walk(dir, 1);
}

function aTestScriptRunsUnder(fs, path, projectRoot, name) {
  let scripts;
  try { scripts = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf-8')).scripts; } catch { return false; }
  if (!scripts || typeof scripts !== 'object') return false;
  const under = new RegExp(`(?:^|[\\s"'=:])(?:\\./)?${name}/`);
  return Object.entries(scripts).some(([key, cmd]) => /test|spec|e2e/i.test(key) && typeof cmd === 'string' && under.test(cmd));
}

/**
 * The root-level directory names under `projectRoot` that are test harnesses
 * BY EVIDENCE. Pass the result to `isTestPath(rel, dirs)`.
 * @param {string} projectRoot
 * @returns {string[]}
 */
function harnessRootDirs(projectRoot) {
  if (typeof projectRoot !== 'string' || !projectRoot) return [];
  const fs = require('fs');
  const path = require('path');
  return HARNESS_CANDIDATES.filter((name) => {
    const dir = path.join(projectRoot, name);
    try { if (!fs.statSync(dir).isDirectory()) return false; } catch { return false; }
    return holdsTestShapedFiles(fs, path, dir) || aTestScriptRunsUnder(fs, path, projectRoot, name);
  });
}

/**
 * Is this project-relative path test / fixture code? Normalises Windows
 * separators here, once — the omission at call sites was the bug this
 * predicate was built to fix.
 * @param {string} relPath
 * @param {string[]} [harnessDirs] root-level dirs proven harness (harnessRootDirs)
 * @returns {boolean}
 */
function isTestPath(relPath, harnessDirs) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const unix = relPath.replace(/\\/g, '/');
  if (TEST_PATH_RE.test(unix) || CASE_SENSITIVE_TEST_PATH_RE.test(unix)) return true;
  return Array.isArray(harnessDirs) && harnessDirs.some((d) => unix.startsWith(`${d}/`));
}

/**
 * The code a test file is named for: `add.test.js`, `add.spec.ts`, `add_test.go`,
 * `test_add.py`, `add_test.py`, `add_spec.rb` all give `add`. The filename
 * grammar lives here, next to the predicate that decides what a test file is,
 * so the two cannot drift (the test-integrity rules had a private copy).
 * @param {string} file
 * @returns {string}
 */
function testSubjectStem(file) {
  const base = String(file || '').replace(/\\/g, '/').split('/').pop();
  return base
    .replace(/\.[^.]+$/, '')
    .replace(/\.(?:test|spec|e2e)$/, '')
    .replace(/_(?:test|spec)$/, '')
    .replace(/^test_/, '');
}

module.exports = { TEST_PATH_RE, isTestPath, harnessRootDirs, testSubjectStem };
