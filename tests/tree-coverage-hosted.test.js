'use strict';
// The fixture's positive control is a real blocking finding from a rule with no judged evidence yet. Since the
// grace ended (2026-11-29) such a rule is advisory, so this file pins standing OFF (=0) to keep the blocking path.
process.env.GATETEST_ENFORCE_STANDING = '0';

/**
 * The hosted path end to end: the loader's coverage fact -> runFullEngine -> the engine's summary ->
 * the verdict posted to the git host's merge gate.
 *
 * Measured 2026-11-14: a hosted scan read 200 of 6,101 files, then reported `envVars`
 * `missing-from-example:GATETEST_API_KEY` (the documenting file was not among the 200) as an error and
 * the merge gate said "failed". Absence on a partial tree is NOT CHECKED; presence is unchanged.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner');
const { computeGateVerdict, treeCoverageOf } = require('../website/app/lib/gate-verdict');
const { readProjectTexts, createCallerIndex } = require('../src/core/caller-index');
const fs = require('fs');
const path = require('path');

const ABSENT_FILES = [
  { path: 'src/a.js', content: 'const k = process.env.GATETEST_API_KEY;\nmodule.exports = k;\n' },
  { path: '.env.example', content: 'OTHER=\n' },
];
const PRESENCE_FILES = [
  { path: 'src/a.js', content: 'const k = process.env.GATETEST_API_KEY;\nmodule.exports = k;\n' },
  { path: 'src/broken.js', content: 'const x = ;\nfunction (\n' },
];
const COVERAGE = { truncated: true, filesAnalysed: 2, filesInRepo: 6101 };

async function hosted(fileContents, coverage) {
  return runFullEngine({ fileContents, modules: ['envVars', 'syntax'], workspaceParent: makeTempDir('gt-hosted-cov-'), coverage });
}

/** What the executor hands the verdict for a hosted result (scan-executor.ts ScanResult). */
function asScanResult(run, extra = {}) {
  return {
    status: 'complete', modules: run.modules, findings: run.findings, findingSummary: run.findingSummary,
    engineMeta: run.engineMeta, engine: 'cli', changedFiles: null, ...extra,
  };
}

const blockingEnv = (run) => run.findings.filter((f) => f.blocking && /env-vars:missing-from-example/.test(f.rule || f.id || ''));

describe('hosted scan over a partial tree', () => {
  it('CONTROL: a complete tree still reports the missing-from-example error and the verdict fails', async () => {
    const run = await hosted(ABSENT_FILES, undefined);
    assert.ok(run.findings.some((f) => /missing-from-example:GATETEST_API_KEY/.test(f.rule || f.id)), 'the absence finding exists on a complete tree');
    assert.strictEqual(run.engineMeta.coverage, null);
  });

  it('the same files on a declared-partial tree: no finding, not checked with the count, coverage on the meta', async () => {
    const run = await hosted(ABSENT_FILES, COVERAGE);
    assert.strictEqual(run.findings.filter((f) => /env-vars:missing-from-example/.test(f.rule || f.id)).length, 0);
    assert.deepStrictEqual(run.engineMeta.coverage, { truncated: true, filesAnalysed: 2, filesInRepo: 6101 });
    const envModule = run.modules.find((m) => m.name === 'envVars');
    assert.ok(envModule, 'the module ran');
    assert.notStrictEqual(envModule.status, 'failed');
  });

  it('the verdict for a result whose only errors were absence findings on a partial tree is not "failed"', async () => {
    const run = await hosted(ABSENT_FILES, COVERAGE);
    const verdict = computeGateVerdict(asScanResult(run, { coverageTruncated: true, filesAnalysed: 2, filesInRepo: 6101 }), 'strict');
    assert.strictEqual(verdict.state, 'success');
    assert.strictEqual(verdict.blocking, 0);
    assert.match(verdict.reason, /2 of 6101 files read/);
    assert.deepStrictEqual(blockingEnv(run), []);
  });

  it('the verdict says WHY the read was partial when the archive failed; silent when no reason is given', () => {
    const base = { status: 'complete', modules: [], findings: [], findingSummary: { total: 0 }, coverageTruncated: true, filesAnalysed: 200, filesInRepo: 6512 };
    const withWhy = treeCoverageOf({ ...base, coverageReason: 'git-host archive for o/r@HEAD not found (404)' });
    assert.match(withWhy.sentence, /200 of 6512 files read \(the whole-repository archive was not used: the git host answered HTTP 404\)/);
    assert.strictEqual(withWhy.reason, 'the git host answered HTTP 404', 'the reason is customer text; the fetch error stays in the server log');
    const without = treeCoverageOf(base);
    assert.doesNotMatch(without.sentence, /archive was not used/);
  });

  it('CONTROL: a presence error on a partial tree still fails the verdict', async () => {
    const run = await hosted(PRESENCE_FILES, COVERAGE);
    assert.ok(run.findings.some((f) => f.blocking), 'the syntax error in a file that WAS read is blocking');
    const verdict = computeGateVerdict(asScanResult(run, { coverageTruncated: true, filesAnalysed: 2, filesInRepo: 6101 }), 'strict');
    assert.strictEqual(verdict.state, 'failure');
    assert.match(verdict.reason, /2 of 6101 files read/);
  });

  it('a complete-tree result carries no coverage note', () => {
    assert.strictEqual(treeCoverageOf({ coverageTruncated: false, filesAnalysed: 5, filesInRepo: 5 }), null);
    assert.strictEqual(treeCoverageOf(null), null);
    assert.strictEqual(computeGateVerdict({ status: 'complete', findings: [], findingSummary: {}, engineMeta: {} }, 'strict').coverage, null);
  });

  it('truncated with unknown counts says so without inventing numbers', () => {
    const c = treeCoverageOf({ coverageTruncated: true });
    assert.match(c.sentence, /only part of the repository was read/);
  });
});

describe('the caller index fails closed on an incomplete tree', () => {
  function tree() {
    const root = makeTempDir('gt-callers-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'lib.js'), 'function helper() {}\nmodule.exports = { helper };\n');
    return root;
  }
  it('FULL tree, no caller anywhere: not referenced', () => {
    const root = tree();
    const isReferenced = createCallerIndex({ projectRoot: root, isTestPath: () => false });
    assert.strictEqual(isReferenced('helper', path.join(root, 'src', 'lib.js')), false);
  });
  it('PARTIAL tree: a caller may sit in an unread file, so it is treated as referenced', () => {
    const root = tree();
    const isReferenced = createCallerIndex({ projectRoot: root, isTestPath: () => false, incomplete: true });
    assert.strictEqual(isReferenced('helper', path.join(root, 'src', 'lib.js')), true);
    assert.strictEqual(readProjectTexts(root, () => false, { incomplete: true }).blind, true);
    assert.strictEqual(readProjectTexts(root, () => false).blind, false);
  });
});
