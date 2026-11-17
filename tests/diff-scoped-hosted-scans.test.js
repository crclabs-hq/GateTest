'use strict';
/**
 * ADR-019: a free pull-request scan checks the change, not the whole repository.
 *
 * Real engine, real executor (transpiled by load-ts-tree); only the repository
 * download is an in-memory repository with a base tree and a head tree.
 *
 * Control pairs:
 *   finding in the diff            reported      | finding outside it       not reported
 *   one-hop neighbour              scanned       | two hops away            not scanned
 *   taint, sink in a changed file  fires         | same taint, untouched    silent
 *   free PR row, base known        diff-scoped   | paid tier, push, api, no base, deletion, switch off: full
 *   the diff-scoped callback       `coverage`    | never `readPartial`, never the host's "read" wording
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { planDiffScope, diffScopeEnabled, DIFF_SCOPE_ENV } = require('../src/core/diff-scope');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback.js');
const { runWorkerTick } = require('../website/app/lib/scan-worker.js');

const BASE_SHA = 'a'.repeat(40);
const LOG = 'function d() { console.log("x"); }\nmodule.exports = d;\n';
const handler = (fn, mod) => `import { ${fn} } from './${mod}';\napp.post('/e', (req, res) => {\n  ${fn}(req.body.cmd);\n  res.end();\n});\n`;
const execer = (fn, extra = '') => `import { execSync } from 'child_process';\nexport function ${fn}(cmd) {\n  return execSync(cmd);\n}\n${extra}`;

/** Base tree; the head differs in src/execa.js only (a console.log added). */
function tree(ref, { deleteUnrelated = false } = {}) {
  const head = ref !== BASE_SHA;
  const fileContents = [
    { path: 'package.json', content: '{"name":"d","version":"1.0.0"}\n' },
    { path: 'src/execa.js', content: execer('runA', head ? LOG : '') },
    { path: 'src/handler.js', content: handler('runA', 'execa.js') + LOG }, // imports the changed file: one hop
    { path: 'src/far.js', content: "import './handler.js';\n" + LOG }, // two hops away
    { path: 'src/unrelated.js', content: LOG },
    { path: 'src/execb.js', content: execer('runB') }, // the same taint, in files the change never touched
    { path: 'src/handler2.js', content: handler('runB', 'execb.js') },
  ].filter((f) => !(head && deleteUnrelated && f.path === 'src/unrelated.js'));
  return { paths: fileContents.map((f) => f.path), fileContents, truncated: false };
}

let runScan;
let deleting = false;
before(() => {
  ({ runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      loadRepoFiles: async (_o, _r, ref) => tree(ref, { deleteUnrelated: deleting }),
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
    },
  }));
});

const files = (res) => new Set((res.findings || []).map((f) => f.file).filter(Boolean));
const taintIn = (res, file) => (res.findings || []).some((f) => f.module === 'crossFileTaint' && f.file === file);
const PR = { baseRef: BASE_SHA, diffScope: { eligible: true } };

describe('planDiffScope: every fallback is named, the control diff-scopes', () => {
  const ok = { eligible: true, base: BASE_SHA, changed: ['src/a.js'], deleted: [], filesInRepo: 100 };
  it('control: a free PR row with a base and a small change is diff-scoped', () => {
    assert.deepEqual(planDiffScope(ok), { scope: 'diff', base: BASE_SHA, changed: ['src/a.js'] });
  });
  for (const [why, patch, reason] of [
    ['not a free PR row', { eligible: false }, /not a free pull-request/],
    ['no base commit', { base: null }, /no base commit/],
    ['base tree unreadable', { changed: null }, /could not be compared/],
    ['capped read', { truncated: true }, /file cap/],
    ['empty change', { changed: [] }, /no changed files/],
    ['deleted files', { deleted: ['src/gone.js'] }, /deletes or renames/],
    ['a huge change', { changed: Array.from({ length: 60 }, (_, i) => `f${i}.js`) }, /over the diff-scope limit/],
    ['the switch is off', { env: { [DIFF_SCOPE_ENV]: '0' } }, /switched off/],
  ]) {
    it(`${why}: full, and says why`, () => {
      const plan = planDiffScope({ ...ok, ...patch });
      assert.equal(plan.scope, 'full');
      assert.match(plan.reason, reason);
    });
  }
  it('the switch defaults ON and only 0/off/false turns it off', () => {
    assert.equal(diffScopeEnabled({}), true);
    for (const v of ['0', 'off', 'false', 'OFF']) assert.equal(diffScopeEnabled({ [DIFF_SCOPE_ENV]: v }), false);
    assert.equal(diffScopeEnabled({ [DIFF_SCOPE_ENV]: '1' }), true);
  });
});

describe('runScan on a free PR row (real engine)', () => {
  let diff; let full;
  before(async () => {
    diff = await runScan('https://github.com/acme/d', 'deterministic', PR);
    full = await runScan('https://github.com/acme/d', 'deterministic', { baseRef: BASE_SHA });
  });

  it('control: the same repo scanned in full reports every file, so the silence below is the scope, not the repo', () => {
    assert.equal(full.engineMeta.diffScope, undefined);
    for (const f of ['src/execa.js', 'src/handler.js', 'src/far.js', 'src/unrelated.js']) assert.ok(files(full).has(f), `full scan reports ${f}`);
    assert.ok(taintIn(full, 'src/execb.js'), 'full scan finds the untouched taint pair');
  });

  it('a finding in the diff is reported', () => {
    assert.equal(diff.engineMeta.diffScope.scope, 'diff');
    assert.ok(files(diff).has('src/execa.js'));
  });

  it('a finding outside the diff is not reported', () => {
    assert.ok(!files(diff).has('src/unrelated.js'));
    assert.ok(!files(diff).has('src/far.js'), 'two hops away is outside the scan set');
    assert.ok(!files(diff).has('src/execb.js') && !files(diff).has('src/handler2.js'));
  });

  it('a direct importer of the changed file is scanned (one hop), and is not "in the change"', () => {
    assert.ok(files(diff).has('src/handler.js'));
    const f = diff.findings.find((x) => x.file === 'src/handler.js');
    assert.equal(f.inChangedFile, false);
  });

  it('a cross-file taint whose sink is in the changed file still fires; the untouched pair stays silent', () => {
    assert.ok(taintIn(diff, 'src/execa.js'), 'sink in the changed file');
    assert.ok(!taintIn(diff, 'src/execb.js'), 'sink in a file the change did not reach');
  });

  it('the coverage line says "diff-scoped", names repo-wide checks, and is not a failed read', () => {
    const d = diff.engineMeta.diffScope;
    assert.match(d.sentence, /^diff-scoped: 1 changed file/);
    assert.ok(d.repoWideChecks.ranWholeTree.includes('crossFileTaint'));
    assert.equal(d.changedFiles, 1);
    assert.ok(d.filesNotChecked >= 3);
    assert.doesNotMatch(d.sentence, /be read from the git host/i);
    assert.equal(diff.readCoverage, null);
  });
});

describe('what stays a full scan', () => {
  it('a paid tier on a PR row (Full, Scan+Fix, Forensic share the path) is never diff-scoped', async () => {
    for (const tier of ['full', 'scan_fix', 'nuclear']) {
      const res = await runScan('https://github.com/acme/d', tier, PR);
      assert.equal(res.engineMeta && res.engineMeta.diffScope, undefined, tier);
      assert.ok(files(res).has('src/unrelated.js'), `${tier} reports the whole repo`);
    }
  });

  it('no base sha falls back to a full scan and says why', async () => {
    const res = await runScan('https://github.com/acme/d', 'deterministic', { diffScope: { eligible: true } });
    assert.equal(res.engineMeta.diffScope, undefined);
    assert.equal(res.engineMeta.diffScopeFallback, 'no base commit');
    assert.ok(files(res).has('src/unrelated.js'));
  });

  it('a change that deletes a file falls back to full', async () => {
    deleting = true;
    try {
      const res = await runScan('https://github.com/acme/d', 'deterministic', PR);
      assert.equal(res.engineMeta.diffScope, undefined);
      assert.match(res.engineMeta.diffScopeFallback, /deletes or renames/);
    } finally { deleting = false; }
  });

  it('the off switch restores the full scan', async () => {
    process.env[DIFF_SCOPE_ENV] = '0';
    try {
      const res = await runScan('https://github.com/acme/d', 'deterministic', PR);
      assert.equal(res.engineMeta.diffScope, undefined);
      assert.match(res.engineMeta.diffScopeFallback, /switched off/);
    } finally { delete process.env[DIFF_SCOPE_ENV]; }
  });
});

describe('the worker decides who is eligible', () => {
  async function eligibleFor(job, extra = {}) {
    let seen = null;
    const qs = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ({ id: 1, event_id: 'e', repository: 'acme/d', sha: 'b'.repeat(40), ref: 'refs/heads/feat', attempts: 1, host: 'github', base_sha: BASE_SHA, ...job }),
      markDone: async () => ({ updated: true, stale: false }),
      markFailed: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
    };
    await runWorkerTick({
      sql: () => [], queueStore: qs, sendCallback: async () => {},
      runScan: async (_u, _t, opts) => { seen = opts; return { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 }; },
      ...extra,
    });
    return seen.diffScope.eligible;
  }
  it('control: a free pull-request row is eligible', async () => {
    assert.equal(await eligibleFor({ pull_request_number: 7 }), true);
  });
  it('a push (the default branch is not on the row) is not', async () => {
    assert.equal(await eligibleFor({ pull_request_number: null }), false);
  });
  it('a Continuous subscriber\'s PR row is not (a paid tier is Craig\'s decision)', async () => {
    const continuousStore = {
      findActiveByRepo: async () => ({ stripe_subscription_id: 'sub_1' }),
      checkAiAllowance: async () => ({ allowed: true }),
      recordAiSpend: async () => {},
    };
    assert.equal(await eligibleFor({ pull_request_number: 7 }, { continuousStore }), false);
  });
});

describe('the callback says "diff-scoped" in `coverage`, never as a failed read', () => {
  const diffScope = {
    scope: 'diff', base: BASE_SHA, filesChecked: 6, changedFiles: 5, neighbourFiles: 1, filesNotChecked: 44,
    repoWideChecks: { ranWholeTree: ['crossFileTaint'], notRun: ['mutation'] },
    sentence: 'diff-scoped: 5 changed files and 1 importing or imported file checked; 1 repo-wide check ran on the whole tree and 1 was not run; the other 44 files were outside this scan',
  };
  const scanResult = (engineMeta) => ({ status: 'complete', modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0 }], totalIssues: 0, duration: 5, engineMeta: { gateStatus: 'PASSED', ...engineMeta } });

  it('carries { scope, base, filesChecked, filesNotChecked, repoWideChecks } and no readPartial', () => {
    const p = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: scanResult({ diffScope }) });
    assert.deepEqual(p.coverage, { scope: 'diff', base: BASE_SHA, filesChecked: 6, filesNotChecked: 44, repoWideChecks: diffScope.repoWideChecks });
    assert.equal('readPartial' in p, false);
    assert.equal(p.status, 'passed');
    assert.match(p.summary, /diff-scoped/);
  });

  it('no diff-scope wording anywhere in the payload matches the host\'s read-partial pattern', () => {
    const p = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: scanResult({ diffScope }) });
    assert.doesNotMatch(JSON.stringify(p), /be read from the git host/i);
  });

  it('control: a full scan has no coverage field', () => {
    const p = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: scanResult({}) });
    assert.equal('coverage' in p, false);
  });

  it('control: a genuine read failure still says readPartial, and the sentence the host matches', () => {
    const readCoverage = { intended: 10, read: 8, unread: 2, byReason: { 'http_503': 2 } };
    const p = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: { ...scanResult({ diffScope }), readCoverage } });
    assert.ok(p.readPartial, 'a failed read is still reported as readPartial');
    assert.equal('coverage' in p, false, 'the failed-read verdict returns before any scope claim');
  });
});

void path;
