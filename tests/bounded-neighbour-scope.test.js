'use strict';
/**
 * An over-limit one-hop set is bounded to the nearest neighbours and declared, never a whole-repo run.
 * Control pairs: over the limit -> bounded, M of N | under the limit -> plain one-hop (no bounded fields);
 * blocker in a changed file -> failed | none in changed files -> passed, scope line on every surface;
 * known changed set -> judged | unknown -> error (unchanged).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { expandOneHop, diffScopeSentence } = require('../src/core/diff-scope.js');
const { computeGateVerdict, commitStateOf } = require('../website/app/lib/gate-verdict.js');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback.js');
const { buildDescription } = require('../website/app/lib/github-callback.js');
const { makeTempDir } = require('./helpers/tmp-dir.js');

function repo(files) {
  const root = makeTempDir('bounded-');
  for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); }
  return root;
}
/** a.js and b.js changed; 6 importers of a.js (one also imports b.js); */
function fixture() {
  const f = { 'package.json': '{"name":"t"}\n', 'src/a.js': 'exports.a = 1;\n', 'src/b.js': 'exports.b = 1;\n' };
  for (const n of ['u1', 'u2', 'u3', 'u4', 'u5']) f[`src/${n}.js`] = `const { a } = require('./a.js');\nexports.${n} = a;\n`;
  f['src/both.js'] = "require('./a.js'); require('./b.js');\n";
  return repo(f);
}

describe('expandOneHop with a limit', () => {
  it('always includes every changed file, then fills with the nearest neighbours up to the limit', () => {
    const r = expandOneHop(fixture(), ['src/a.js', 'src/b.js'], { limit: 4 });
    assert.equal(r.bounded, true);
    assert.equal(r.neighboursTotal, 6);
    assert.equal(r.scanSet.length, 4);
    assert.deepEqual(r.scanSet.slice(0, 2), ['src/a.js', 'src/b.js']);
    assert.ok(r.neighbours.includes('src/both.js'), 'tied to both changed files, so nearest');
    assert.deepEqual(r.neighbours, ['src/both.js', 'src/u1.js']);
  });
  it('a limit below the changed count still keeps every changed file', () => {
    const r = expandOneHop(fixture(), ['src/a.js', 'src/b.js'], { limit: 1 });
    assert.deepEqual(r.scanSet, ['src/a.js', 'src/b.js']);
    assert.equal(r.neighbours.length, 0);
  });
  it('is deterministic: the same input gives the same set, twice', () => {
    const root = fixture();
    const one = expandOneHop(root, ['src/a.js', 'src/b.js'], { limit: 5 });
    const two = expandOneHop(root, ['src/a.js', 'src/b.js'], { limit: 5 });
    assert.deepEqual(one, two);
  });
  it('control: under the limit nothing is bounded and every neighbour is checked', () => {
    const r = expandOneHop(fixture(), ['src/a.js', 'src/b.js'], { limit: 50 });
    assert.equal(r.bounded, false);
    assert.equal(r.neighbours.length, 6);
    assert.equal(expandOneHop(fixture(), ['src/a.js', 'src/b.js']).bounded, false);
  });
  it('the sentence states M of N only when bounded', () => {
    const d = { changedFiles: 2, neighbourFiles: 2, filesNotChecked: 3, repoWideChecks: { ranWholeTree: [], notRun: [] } };
    assert.match(diffScopeSentence({ ...d, bounded: true, neighboursTotal: 6 }), /2 of 6 one-hop neighbours checked \(nearest by import distance\)/);
    assert.doesNotMatch(diffScopeSentence(d), /one-hop neighbours checked/);
  });
});

const sentence = diffScopeSentence({ changedFiles: 25, neighbourFiles: 125, filesNotChecked: 3350, bounded: true, neighboursTotal: 400, repoWideChecks: { ranWholeTree: [], notRun: [] } });
const meta = { gateStatus: 'PASSED', diffScope: { scope: 'diff', kind: 'bounded-neighbours', base: 'b', filesChecked: 150, changedFiles: 25, neighbourFiles: 125, neighboursChecked: 125, neighboursTotal: 400, filesNotChecked: 3350, repoWideChecks: { ranWholeTree: [], notRun: [] }, sentence } };
const f = (file, inDiff, extra = {}) => ({ module: 'security', rule: 'r', file, line: 1, blocking: true, severity: 'error', inDiff, ...extra });
function scan(findings, over = {}) {
  return { status: 'complete', engine: 'cli', modules: [{ name: 'security', status: 'passed', checks: 1, issues: findings.length }], totalIssues: findings.length, findings, findingSummary: { blocking: findings.filter((x) => x.blocking).length }, changedFiles: 25, engineMeta: { ...meta, gateStatus: findings.length ? 'BLOCKED' : 'PASSED' }, ...over };
}
const payload = (r) => buildGluecronPayload({ repository: 'o/r', sha: 'x', ref: 'refs/heads/f', scanResult: r });

describe('bounded-neighbour verdicts are the normal diff-scoped verdicts', () => {
  it('a blocking finding in a changed file is failed', () => {
    const r = scan([f('src/a.js', true), f('old.js', false)]);
    assert.equal(computeGateVerdict(r, 'strict').state, 'failure');
    assert.equal(payload(r).status, 'failed');
  });
  it('no blocking finding in the change or the checked neighbours is passed, with the scope line on the callback and the status', () => {
    const r = scan([f('old.js', false)]);
    const v = computeGateVerdict(r, 'strict');
    assert.equal(v.state, 'success');
    assert.equal(commitStateOf(r, v), 'success');
    const p = payload(r);
    assert.equal(p.status, 'passed');
    assert.match(p.summary, /125 of 400 one-hop neighbours checked \(nearest by import distance\)/);
    assert.equal(p.coverage.scope, 'diff');
    assert.match(buildDescription(scan([])), /Diff-scoped/);
  });
  it('control: an unknown changed set is still error', () => {
    for (const changedFiles of [null, undefined]) {
      const r = scan([f('old.js', undefined)].map(({ inDiff, ...x }) => x), { changedFiles, engineMeta: { gateStatus: 'BLOCKED', diffScopeFallback: 'the base tree could not be compared' } });
      assert.equal(computeGateVerdict(r, 'strict').state, 'error');
      assert.equal(payload(r).status, 'error');
    }
  });
});

describe('the callback body of a bounded-neighbours scan keeps the v2 coverage contract', () => {
  const BASE = 'b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0';
  const bounded = () => ({ ...scan([f('old.js', false)]), baseRef: BASE, filesAnalysed: 3500, filesInRepo: 3500, engineMeta: { ...meta, diffScope: { ...meta.diffScope, base: BASE } } });
  it('coverage.scope is "diff" and attribution "base" (never a new scope value), with the bound in extra keys', () => {
    const p = payload(bounded());
    assert.equal(p.status, 'passed');
    assert.equal(p.coverage.scope, 'diff');
    assert.equal(p.coverage.attribution, 'base');
    assert.equal(p.coverage.base, BASE);
    assert.equal(p.coverage.filesChecked, 150);
    assert.equal(p.coverage.filesNotChecked, 3350);
    assert.equal(p.coverage.diffScope, 'bounded-neighbours');
    assert.equal(p.coverage.neighboursChecked, 125);
    assert.equal(p.coverage.neighboursTotal, 400);
    assert.match(p.coverage.scopeNote, /^125 of 400 one-hop neighbours checked \(nearest by import distance\)$/);
  });
  it('control: an ordinary diff scan carries none of the extra keys', () => {
    const r = bounded(); r.engineMeta.diffScope = { ...r.engineMeta.diffScope }; delete r.engineMeta.diffScope.kind;
    const c = payload(r).coverage;
    assert.equal(c.scope, 'diff');
    assert.equal('diffScope' in c, false);
    assert.equal('neighboursTotal' in c, false);
  });
});
