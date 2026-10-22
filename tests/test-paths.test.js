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

describe('test-paths — a repo-root integration/ harness (fastify, nest; 2026-10-21)', () => {
  // fastify keeps `integration/server.js` + `integration/test.sh` at the root: a
  // server the shell script curls. nest keeps `integration/microservices/…`.
  // The directory is a harness ONLY at the project root — `src/integration/`
  // is where an application keeps its third-party integrations, and
  // `integrations/` / `integration-service/` are different words.
  it('root-level integration/ is a harness', () => {
    for (const p of ['integration/server.js', 'integration/microservices/src/app.controller.ts', 'integration\\server.js']) {
      assert.strictEqual(isTestPath(p), true, p);
    }
  });
  it('NEGATIVE CONTROL: the word anywhere else, or as part of another segment, is application code', () => {
    for (const p of ['src/integration/stripe.js', 'packages/api/integration/server.js', 'integrations/slack.js', 'integration-service/server.js', 'integration.js', 'src/integrationRoutes.js']) {
      assert.strictEqual(isTestPath(p), false, p);
    }
  });
});
