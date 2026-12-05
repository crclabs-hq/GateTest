'use strict';
/**
 * src/core/test-paths.js — the one definition of "is this a test path"
 * (181 files depend on it transitively: every module through
 * BaseModule._isTestPath, the dependency-reachability walker and session
 * telemetry directly). tests/test-path-canonical.test.js holds the MATCH /
 * NO_MATCH word lists and the drift guard; this file pins the home itself:
 * the export identity, the normalising, and the non-string inputs.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { TEST_PATH_RE, isTestPath } = require('../src/core/test-paths');
const BaseModule = require('../src/modules/base-module');

describe('test-paths — one definition, imported', () => {
  it('BaseModule re-exports the very same RegExp object, and _isTestPath delegates to isTestPath', () => {
    assert.strictEqual(BaseModule.TEST_PATH_RE, TEST_PATH_RE);
    const probe = new BaseModule('probe', 'probe');
    for (const p of ['tests/a.js', 'src/a.js', 'app/test_views.py', 'src\\__tests__\\a.js']) {
      assert.strictEqual(probe._isTestPath(p), isTestPath(p), p);
    }
  });
  it('isTestPath normalises Windows separators — the omission at call sites was the bug it was built to fix', () => {
    assert.strictEqual(isTestPath('src\\__tests__\\a.js'), true);
    assert.strictEqual(isTestPath('src\\latest\\a.js'), false);
  });
  it('non-string and empty inputs are not test paths, never a throw', () => {
    for (const v of [undefined, null, 0, '', {}, []]) assert.strictEqual(isTestPath(v), false);
  });
  it('POSITIVE / NEGATIVE CONTROL — a test dir segment matches, the word inside an identifier does not', () => {
    assert.strictEqual(isTestPath('pkg/js_tests/run.js'), true);
    assert.strictEqual(isTestPath('src/contest.py'), false);
    assert.strictEqual(isTestPath('src/attestation.js'), false);
  });
});

describe('test-paths — a repo-root integration/ harness is proven by the project, not by the word (fastify, nest; review of #6803)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { harnessRootDirs } = require('../src/core/test-paths');
  const project = (files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-harness-'));
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    return root;
  };
  const dirsOf = (files) => {
    const root = project(files);
    try { return harnessRootDirs(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };

  it('the path alone never decides: integration/ is application code without evidence', () => {
    for (const p of ['integration/server.js', 'integration/a.js']) assert.strictEqual(isTestPath(p), false, p);
    assert.strictEqual(isTestPath('integration/server.js', []), false);
  });

  it('a root integration/ holding a runner script (fastify test.sh) or spec files (nest) is a harness', () => {
    assert.deepStrictEqual(dirsOf({ 'integration/server.js': 'x', 'integration/test.sh': 'curl' }), ['integration']);
    assert.deepStrictEqual(dirsOf({ 'integration/microservices/e2e/app.spec.ts': 'x', 'integration/microservices/src/a.ts': 'x' }), ['integration']);
  });

  it('a root integration/ run by a test script in package.json is a harness', () => {
    assert.deepStrictEqual(dirsOf({ 'integration/a.js': 'x', 'package.json': JSON.stringify({ scripts: { 'test:integration': 'node integration/a.js' } }) }), ['integration']);
  });

  it('NEGATIVE CONTROL: production code in integration/, a build script that merely names it, or no directory at all', () => {
    assert.deepStrictEqual(dirsOf({ 'integration/a.js': 'app.delete("/x")', 'integration/lib/b.js': 'x' }), []);
    assert.deepStrictEqual(dirsOf({ 'integration/a.js': 'x', 'package.json': JSON.stringify({ scripts: { build: 'node integration/a.js', start: 'node integration/a.js' } }) }), []);
    assert.deepStrictEqual(dirsOf({ 'src/a.js': 'x' }), []);
  });

  it('only the ROOT directory counts: the word anywhere else, or inside another segment, is application code', () => {
    for (const p of ['src/integration/stripe.js', 'packages/api/integration/server.js', 'integrations/slack.js', 'integration-service/server.js', 'integration.js', 'src/integrationRoutes.js']) {
      assert.strictEqual(isTestPath(p, ['integration']), false, p);
    }
    for (const p of ['integration/server.js', 'integration/microservices/src/app.controller.ts', 'integration\\server.js']) {
      assert.strictEqual(isTestPath(p, ['integration']), true, p);
    }
  });
});

describe('test-paths — Go test files, and the stem a test file is named for (GT-D.4 review)', () => {
  const { testSubjectStem } = require('../src/core/test-paths');

  it('isTestPath knows `<name>_test.go`, and the word inside an identifier stays application code', () => {
    for (const p of ['add_test.go', 'pkg/add_test.go', 'internal\\db\\db_test.go']) assert.strictEqual(isTestPath(p), true, p);
    for (const p of ['add.go', 'src/contest.go', 'src/latest.go', 'src/test.go', 'src/testing.go']) assert.strictEqual(isTestPath(p), false, p);
  });

  it('testSubjectStem names the code a test file is for, across the conventions the predicate knows', () => {
    const CASES = [
      ['tests/add.test.js', 'add'],
      ['src/add.spec.ts', 'add'],
      ['e2e/add.e2e.js', 'add'],
      ['pkg/add_test.go', 'add'],
      ['tests/test_add.py', 'add'],
      ['tests/add_test.py', 'add'],
      ['spec/add_spec.rb', 'add'],
      ['src/add.js', 'add'],
      ['pkg\\add_test.go', 'add'],
    ];
    for (const [file, stem] of CASES) assert.strictEqual(testSubjectStem(file), stem, file);
  });

  it('CONTROL: a test file and the source it is named for share a stem; unrelated files do not; junk is empty, never a throw', () => {
    assert.strictEqual(testSubjectStem('tests/add.test.js'), testSubjectStem('src/add.js'));
    assert.notStrictEqual(testSubjectStem('tests/add.test.js'), testSubjectStem('src/sub.js'));
    for (const v of [undefined, null, '', 0]) assert.strictEqual(testSubjectStem(v), '');
  });
});

describe('test-paths — Kotlin and Swift test classes, target dirs, and playgrounds', () => {
  const MATCH = [
    'src/main/kotlin/com/acme/OrderServiceTest.kt',
    'FooTests.kt',
    'Parser.spec.kt',
    'Build.spec.kts',
    'shared/src/commonTest/kotlin/FakeSyncer.kt',
    'shared\\src\\commonTest\\kotlin\\FakeSyncer.kt',
    'app/src/androidTest/kotlin/App.kt',
    'app/src/jvmTest/kotlin/Jvm.kt',
    'src/testFixtures/kotlin/Helper.kt',
    'Sources/OrderServiceTest.swift',
    'MyAppTests.swift',
    'MyAppTests/Checks.swift',
    'MyAppTests\\Checks.swift',
    'AppUITests/Flow.swift',
    'UITesting/Launch.swift',
    'Demo.playground/Contents.swift',
    'Demo.playground\\Contents.swift',
  ];
  const NO_MATCH = [
    'src/main/kotlin/Contest.kt',
    'src/main/kotlin/Latest.kt',
    'src/main/kotlin/Inspect.kt',
    'src/main/kotlin/androidx/compose/animation/core/AnimationSpec.kt',
    'src/main/kotlin/com/acme/TypeSpec.kt',
    'src/main/kotlin/com/acme/FileSpec.kt',
    'BuildSpec.kts',
    'src/main/kotlin/OrderServiceTest.kt.bak',
    'a/FooTest.kt/b.kt',
    'src/contest/Main.kt',
    'src/testing/Main.kt',
    'src/testutils/Main.kt',
    'src/pages/testResults/Report.tsx',
    'src/testAccount/billing.ts',
    'src/testUtils/Helper.java',
    'src/features/ABTest/ExperimentService.ts',
    'src/api/speedTest/server.go',
    'src/routes/labTests/results.ts',
    'src/modules/bloodTest/patient.py',
    'Sources/Contest.swift',
    'Sources/Latest.swift',
    'Sources/MyAppTests.swift.bak',
    'a/MyAppTests.swift/b.swift',
    'Sources/UITestingHelper/App.swift',
    'playground/App.swift',
    '.playground/app.js',
    'Sources/Demo.playground.swift',
  ];
  it('matches Kotlin/Swift test classes, KMP/XCTest target dirs, and .playground bundles', () => {
    for (const p of MATCH) assert.strictEqual(isTestPath(p), true, p);
  });
  it('NEGATIVE CONTROL: rejects production Spec classes, domain *Test/test* dirs, and bare .playground/', () => {
    for (const p of NO_MATCH) assert.strictEqual(isTestPath(p), false, p);
  });
});
