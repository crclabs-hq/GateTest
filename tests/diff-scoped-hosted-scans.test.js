'use strict';
/**
 * ADR-020: a free pull-request scan checks the change, not the whole repository.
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
const { planDiffScope, diffScopeEnabled, DIFF_SCOPE_ENV, FULL_SCAN_MAX_FILES } = require('../src/core/diff-scope');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback.js');
const { runWorkerTick } = require('../website/app/lib/scan-worker.js');
const { processPushEvent } = require('../website/app/lib/events-push.js');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner');
const crypto = require('crypto');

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
    ...Array.from({ length: 9 }, (_, i) => ({ path: `src/filler/f${i}.js`, content: `export const f${i} = ${i};\n` })), // room under the one-hop limit (16 files: limit 4, the one-hop set is 2)
  ].filter((f) => !(head && deleteUnrelated && f.path === 'src/unrelated.js'));
  return { paths: fileContents.map((f) => f.path), fileContents, truncated: false };
}

let runScan;
before(() => {
  ({ runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      // The repo named `del` is the one whose head deletes a file, so that case needs no shared flag and can run beside the others.
      loadRepoFiles: async (_o, r, ref) => tree(ref, { deleteUnrelated: r === 'del' }),
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: 'test-token', source: 'test' }),
      isRepoNotFound: () => false,
      fetchCommitParents: async () => ({ parents: ['c'.repeat(40)] }), // an ordinary one-parent head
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
    ['not a free PR row', { eligible: false }, /not a free pull-request or branch scan/],
    ['no base commit', { base: null }, /no base commit/],
    ['base tree unreadable', { changed: null }, /could not be compared/],
    ['capped read', { truncated: true }, /file cap/],
    ['empty change', { changed: [] }, /no changed files/],
    ['a huge change in a repository small enough to scan whole', { changed: Array.from({ length: 60 }, (_, i) => `f${i}.js`) }, /over the diff-scope limit.*small enough to scan in full/],
    ['the switch is off', { env: { [DIFF_SCOPE_ENV]: '0' } }, /switched off/],
  ]) {
    it(`${why}: full, and says why`, () => {
      const plan = planDiffScope({ ...ok, ...patch });
      assert.equal(plan.scope, 'full');
      assert.match(plan.reason, reason);
    });
  }
  it('a capped tree stays full unless the changed set is complete; with it the plan is diff and says treeCapped', () => {
    assert.equal(planDiffScope({ ...ok, truncated: true, changedSetComplete: false }).scope, 'full');
    assert.equal(planDiffScope({ ...ok, truncated: true }).scope, 'full', 'absent means not complete');
    assert.deepEqual(planDiffScope({ ...ok, truncated: true, changedSetComplete: true }), { scope: 'diff', base: BASE_SHA, changed: ['src/a.js'], treeCapped: true });
    assert.equal(planDiffScope({ ...ok, changedSetComplete: true }).treeCapped, undefined, 'a tree that fitted is not called capped');
  });
  it('a deletion or rename stays diff-scoped and names the deleted paths (ADR-020 section 4)', () => {
    assert.deepEqual(planDiffScope({ ...ok, deleted: ['src/gone.js'] }), { scope: 'diff', base: BASE_SHA, changed: ['src/a.js'], deleted: ['src/gone.js'] });
  });
  it('a deleted non-JS file: a small repository gets a full scan, a large one stays diff-scoped and says its importers were not looked for', () => {
    const small = planDiffScope({ ...ok, deleted: ['svc/gone.py'], filesInRepo: FULL_SCAN_MAX_FILES - 1 });
    assert.equal(small.scope, 'full');
    assert.match(small.reason, /cannot follow \(svc\/gone\.py\).*small enough to scan in full/);
    const large = planDiffScope({ ...ok, deleted: ['svc/gone.py', 'src/gone.js', 'data/x.json'], filesInRepo: 3846 });
    assert.equal(large.scope, 'diff');
    assert.deepEqual(large.deletedNotLookedFor, ['svc/gone.py', 'data/x.json']);
    assert.equal(planDiffScope({ ...ok, deleted: ['src/gone.js'], filesInRepo: 3846 }).deletedNotLookedFor, undefined, 'control: a JS deletion has nothing unlooked');
    assert.equal(planDiffScope({ ...ok, deleted: ['src/gone.ts'], filesInRepo: 50 }).scope, 'diff', 'control: a JS/TS deletion in a small repository is unchanged');
  });
  it('an oversized change stays diff-scoped, flagged oversized, once the repository is too big to scan whole', () => {
    const many = Array.from({ length: 162 }, (_, i) => `src/f${i}.js`);
    const plan = planDiffScope({ ...ok, changed: many, filesInRepo: 3846 });
    assert.equal(plan.scope, 'diff');
    assert.equal(plan.oversized, true);
    assert.equal(plan.changed.length, 162, 'every changed file stays');
    assert.equal(planDiffScope({ ...ok, changed: many, filesInRepo: FULL_SCAN_MAX_FILES - 1 }).scope, 'full', 'control: under the threshold the whole tree is still the answer');
    assert.equal(planDiffScope({ ...ok, changed: many, filesInRepo: FULL_SCAN_MAX_FILES }).scope, 'diff');
    assert.equal(planDiffScope({ ...ok, filesInRepo: 3846 }).oversized, undefined, 'an in-limit change is not called oversized');
  });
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
  // The scans are independent and their wall time is process start-up, so the ones that need no
  // process-wide switch run together; the off-switch case sets an env var and runs alone, after them.
  const TIERS = ['full', 'scan_fix', 'nuclear'];
  let tierRes; let noBase; let deletes;
  before(async () => {
    [tierRes, noBase, deletes] = await Promise.all([
      Promise.all(TIERS.map((tier) => runScan('https://github.com/acme/d', tier, PR))),
      runScan('https://github.com/acme/d', 'deterministic', { diffScope: { eligible: true } }),
      runScan('https://github.com/acme/del', 'deterministic', PR),
    ]);
  });

  it('a paid tier on a PR row (Full, Scan+Fix, Forensic share the path) is never diff-scoped', () => {
    for (const [i, tier] of TIERS.entries()) {
      const res = tierRes[i];
      assert.equal(res.engineMeta && res.engineMeta.diffScope, undefined, tier);
      assert.ok(files(res).has('src/unrelated.js'), `${tier} reports the whole repo`);
    }
  });

  it('no base sha falls back to a full scan and says why', () => {
    assert.equal(noBase.engineMeta.diffScope, undefined);
    assert.equal(noBase.engineMeta.diffScopeFallback, 'no base commit');
    assert.ok(files(noBase).has('src/unrelated.js'));
  });

  it('a change that deletes a file stays diff-scoped (nothing imports the deleted file here)', () => {
    assert.equal(deletes.engineMeta.diffScope.scope, 'diff');
    assert.equal(deletes.engineMeta.diffScopeFallback, undefined);
    assert.equal(deletes.engineMeta.diffScope.deletedImporters, undefined);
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
  it('control: a free pull-request row is eligible, even on a default-looking head name', async () => {
    assert.equal(await eligibleFor({ pull_request_number: 7 }), true);
    assert.equal(await eligibleFor({ pull_request_number: 7, ref: 'refs/heads/main' }), true);
  });
  it('a push to a non-default branch head is eligible (the merge gate sends no PR number)', async () => {
    assert.equal(await eligibleFor({ pull_request_number: null, ref: 'refs/heads/fix/x' }), true);
  });
  it('a push to a default-looking branch, a tag and a bare ref are not', async () => {
    for (const ref of ['refs/heads/main', 'refs/heads/master', 'refs/heads/Develop', 'refs/tags/v1', 'feature', null]) {
      assert.equal(await eligibleFor({ pull_request_number: null, ref }), false, String(ref));
    }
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

describe('a real Merjax merge-gate request becomes a diff-scoped scan, end to end', () => {
  // The body shape tests/events-push.test.js pins for the merge gate: an eventId, no eventType, no PR
  // number, a baseSha (the merge-base with the default branch) and a feature-branch ref.
  const gateBody = { eventId: 'gate-9f3c1c1e-0001', repository: 'acme/d', ref: 'refs/heads/fix/x', sha: 'b'.repeat(40), baseSha: BASE_SHA, source: 'gluecron', mode: 'blocking' };
  const SECRET = 'diff-scope-test-secret';
  const queueFor = (row) => ({
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => row,
    markDone: async () => ({ updated: true, stale: false }),
    markFailed: async () => ({ updated: true, stale: false }),
    markNotChecked: async () => ({ updated: true, stale: false }),
  });

  it('events-push queues it, the worker marks it eligible, the real scan is diff-scoped and the callback says so', async () => {
    const enqueued = [];
    const raw = JSON.stringify(gateBody);
    const res = await processPushEvent({
      rawBody: raw,
      signatureHeader: 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex'),
      env: { GLUECRON_EMITTER_SECRET: SECRET },
      sql: () => [],
      queueStore: { getQueueDepth: async () => 0, enqueueScan: async (a) => { enqueued.push(a); return { id: 5, duplicate: false }; } },
    });
    assert.equal(res.status, 202);
    assert.equal(enqueued[0].pullRequestNumber, null, 'a gate row carries no PR number: the old rule left it a full scan');
    assert.equal(enqueued[0].baseSha, BASE_SHA);

    const row = { id: 5, event_id: enqueued[0].eventId, repository: 'acme/d', sha: enqueued[0].sha, ref: enqueued[0].ref, pull_request_number: null, base_sha: enqueued[0].baseSha, host: 'gluecron', attempts: 1 };
    const callbacks = [];
    await runWorkerTick({ sql: () => [], queueStore: queueFor(row), runScan, sendCallback: async (a) => { callbacks.push(a); } });
    assert.ok(callbacks.length >= 1, 'a verdict callback was sent');
    const scanResult = callbacks[0].scanResult;
    assert.equal(scanResult.engineMeta.diffScope.scope, 'diff', 'the gate row was diff-scoped');
    assert.ok(files(scanResult).has('src/execa.js') && !files(scanResult).has('src/unrelated.js'));
    const payload = buildGluecronPayload({ repository: 'acme/d', sha: row.sha, scanResult });
    assert.equal(payload.coverage.scope, 'diff');
    assert.equal('readPartial' in payload, false);
  });

  it('control: the same gate body for the default branch stays a full scan', async () => {
    const row = { id: 6, event_id: 'g2', repository: 'acme/d', sha: 'b'.repeat(40), ref: 'refs/heads/main', pull_request_number: null, base_sha: BASE_SHA, host: 'gluecron', attempts: 1 };
    const callbacks = [];
    await runWorkerTick({ sql: () => [], queueStore: queueFor(row), runScan, sendCallback: async (a) => { callbacks.push(a); } });
    assert.equal(callbacks[0].scanResult.engineMeta.diffScope, undefined);
    assert.ok(files(callbacks[0].scanResult).has('src/unrelated.js'));
  });
});

describe('repo-wide modules: a finding that cites a changed file is kept, one that cites only an unchanged file is dropped', () => {
  const cyc = (self, other) => `import { ${other} } from './${other === 'b' ? 'c1b' : 'c1a'}.js';\nexport const ${self} = () => ${other};\n`;
  const repo = [
    { path: 'package.json', content: '{"name":"t","version":"1.0.0"}\n' },
    { path: 'src/c1a.js', content: cyc('a', 'b') }, { path: 'src/c1b.js', content: cyc('b', 'a') },
    { path: 'src/c2a.js', content: "import { b } from './c2b.js';\nexport const a = () => b;\n" },
    { path: 'src/c2b.js', content: "import { a } from './c2a.js';\nexport const b = () => a;\n" },
    { path: 'src/e1.js', content: 'export const k = process.env.ZZ_ONE_SECRET_TOKEN;\n' },
    { path: 'src/e2.js', content: 'export const k = process.env.ZZ_TWO_SECRET_TOKEN;\n' },
    { path: '.env.example', content: 'OTHER=1\n' },
    { path: 'src/o1.js', content: 'export function neverUsedOne() { return 1; }\n' },
    { path: 'src/o2.js', content: 'export function neverUsedTwo() { return 2; }\n' },
    { path: 'openapi.json', content: JSON.stringify({ openapi: '3.0.0', info: { title: 't', version: '1' }, paths: { '/alpha': { get: { responses: { 200: { description: 'ok' } } } } } }) },
    { path: 'src/routes1.js', content: "const express = require('express');\nconst app = express();\napp.get('/alpha', (req, res) => res.end());\napp.get('/gamma', (req, res) => res.end());\n" },
    { path: 'src/routes2.js', content: "const express = require('express');\nconst app = express();\napp.get('/delta', (req, res) => res.end());\n" },
    ...Array.from({ length: 40 }, (_, i) => ({ path: `src/filler/g${i}.js`, content: `export const g${i} = ${i};\n` })), // room under the one-hop limit
  ];
  const run = (diffScope) => runFullEngine({ suite: 'full', modules: ['importCycle', 'envVars', 'deadCode', 'openapiDrift'], fileContents: repo, deadlineMs: Date.now() + 120000, ...(diffScope ? { diffScope } : {}) });
  const has = (res, module, file, needle) => (res.findings || []).some((f) => f.module === module && f.file === file && (!needle || String(f.message).includes(needle)));
  let full; let diff;
  before(async () => {
    full = await run(null);
    diff = await run({ base: BASE_SHA, changed: ['src/c1a.js', 'src/e1.js', 'src/o1.js', 'src/routes1.js'] });
  });

  it('control: the full scan reports every one of them, so each drop below is the scope', () => {
    assert.ok(has(full, 'envVars', 'src/e2.js') && has(full, 'deadCode', 'src/o2.js') && has(full, 'openapiDrift', 'src/routes2.js'));
    assert.equal(full.findings.filter((f) => f.module === 'importCycle').length, 2);
  });
  it('envVars: kept for the changed reader, dropped for the unchanged one', () => {
    assert.ok(has(diff, 'envVars', 'src/e1.js', 'ZZ_ONE_SECRET_TOKEN'));
    assert.ok(!has(diff, 'envVars', 'src/e2.js'));
  });
  it('deadCode: kept for the changed file, dropped for the unchanged one', () => {
    assert.ok(has(diff, 'deadCode', 'src/o1.js', 'neverUsedOne'));
    assert.ok(!has(diff, 'deadCode', 'src/o2.js'));
  });
  it('openapiDrift: a changed route missing from the spec is kept, an unchanged one is dropped', () => {
    assert.ok(has(diff, 'openapiDrift', 'src/routes1.js', '/gamma'));
    assert.ok(!has(diff, 'openapiDrift', 'src/routes2.js'));
  });
  it('importCycle cannot attribute a cycle to a file (file: null): it runs whole-tree and reports ALL cycles (recorded limit, ADR-020)', () => {
    const cycles = diff.findings.filter((f) => f.module === 'importCycle');
    assert.equal(cycles.length, 2, 'the cycle through the changed file and the one that does not touch it');
    assert.ok(cycles.every((f) => !f.file));
  });
});

describe('the real default branch decides when the event states it; the name list only when it does not', () => {
  const { diffScopeRowDecision, defaultBranchName } = require('../src/core/diff-scope');
  const { extractGitHubEvent } = require('../website/app/lib/github-events.js');
  const row = (ref, defaultBranch) => ({ ref, defaultBranch });

  it('a push to the stated default branch is full, whatever it is called (canary, next, v2, gh-pages)', () => {
    for (const d of ['canary', 'next', 'v2', 'gh-pages']) {
      const r = diffScopeRowDecision(row(`refs/heads/${d}`, d));
      assert.deepEqual(r, { eligible: false, decidedBy: 'default-branch' }, d);
    }
  });
  it('a feature branch is diff-scoped, and so is `main` when the stated default is something else', () => {
    assert.deepEqual(diffScopeRowDecision(row('refs/heads/fix/x', 'canary')), { eligible: true, decidedBy: 'default-branch' });
    assert.deepEqual(diffScopeRowDecision(row('refs/heads/main', 'canary')), { eligible: true, decidedBy: 'default-branch' });
  });
  it('an unknown default falls back to the name list, and says so', () => {
    assert.deepEqual(diffScopeRowDecision(row('refs/heads/main', null)), { eligible: false, decidedBy: 'name-list' });
    assert.deepEqual(diffScopeRowDecision(row('refs/heads/fix/x', undefined)), { eligible: true, decidedBy: 'name-list' });
    assert.deepEqual(diffScopeRowDecision(row('refs/heads/main', 'not a branch!')), { eligible: false, decidedBy: 'name-list' });
  });
  it('defaultBranchName accepts a name or a ref and nothing else', () => {
    assert.equal(defaultBranchName('refs/heads/next'), 'next');
    assert.equal(defaultBranchName('a/../b'), null);
    assert.equal(defaultBranchName(42), null);
  });

  it('GitHub: the payload\'s repository.default_branch is carried on the push event', () => {
    const push = extractGitHubEvent('push', 'd1', { ref: 'refs/heads/canary', after: 'a'.repeat(40), before: 'c'.repeat(40), repository: { full_name: 'a/b', default_branch: 'canary' } });
    assert.equal(push.payload.defaultBranch, 'canary');
    const none = extractGitHubEvent('push', 'd2', { ref: 'refs/heads/x', after: 'a'.repeat(40), repository: { full_name: 'a/b' } });
    assert.equal(none.payload.defaultBranch, null);
  });

  async function workerSees(job, metadata) {
    let seen = null;
    const qs = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ({ id: 1, event_id: 'e', repository: 'acme/d', sha: 'b'.repeat(40), attempts: 1, host: 'github', base_sha: BASE_SHA, pull_request_number: null, metadata, ...job }),
      markDone: async () => ({ updated: true, stale: false }),
      markFailed: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
    };
    await runWorkerTick({
      sql: () => [], queueStore: qs, sendCallback: async () => {},
      runScan: async (_u, _t, opts) => { seen = opts; return { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 }; },
    });
    return seen.diffScope;
  }
  it('worker, GitHub default_branch canary: a push to canary stays full, a feature branch is diff-scoped', async () => {
    assert.equal((await workerSees({ ref: 'refs/heads/canary' }, { defaultBranch: 'canary' })).eligible, false);
    assert.deepEqual(await workerSees({ ref: 'refs/heads/feat' }, { defaultBranch: 'canary' }), { eligible: true, decidedBy: 'default-branch' });
  });
  it('Merjax defaultBranch next: the body is read, stored on the row, and a push to next stays full', async () => {
    const enqueued = [];
    const raw = JSON.stringify({ eventId: '9f3c1c1e-0002-4000-8000-000000000001', repository: 'acme/d', ref: 'refs/heads/next', sha: 'b'.repeat(40), baseSha: BASE_SHA, source: 'gluecron', mode: 'blocking', defaultBranch: 'next' });
    const res = await processPushEvent({
      rawBody: raw,
      signatureHeader: 'sha256=' + crypto.createHmac('sha256', 's').update(raw).digest('hex'),
      env: { GLUECRON_EMITTER_SECRET: 's' },
      sql: () => [],
      queueStore: { getQueueDepth: async () => 0, enqueueScan: async (a) => { enqueued.push(a); return { id: 1, duplicate: false }; } },
    });
    assert.equal(res.status, 202);
    assert.equal(enqueued[0].metadata.defaultBranch, 'next');
    assert.equal(enqueued[0].metadata.eventId, '9f3c1c1e-0002-4000-8000-000000000001', 'the sender eventId is still kept');
    assert.equal((await workerSees({ ref: 'refs/heads/next', host: 'gluecron' }, enqueued[0].metadata)).eligible, false);
  });
  it('control: no stated default, a push to a feature branch still diff-scopes and records the name list', async () => {
    assert.deepEqual(await workerSees({ ref: 'refs/heads/feat' }, null), { eligible: true, decidedBy: 'name-list' });
  });
  it('a failed subscription lookup is never diff-scoped (the tier is unknown)', async () => {
    let seen = null;
    const qs = {
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ({ id: 1, event_id: 'e', repository: 'acme/d', sha: 'b'.repeat(40), ref: 'refs/heads/feat', attempts: 1, host: 'github', base_sha: BASE_SHA, pull_request_number: 7 }),
      markDone: async () => ({ updated: true, stale: false }),
      markFailed: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
    };
    const origError = console.error;
    console.error = () => {};
    try {
      await runWorkerTick({
        sql: () => [], queueStore: qs, sendCallback: async () => {},
        continuousStore: { findActiveByRepo: async () => { throw new Error('db down'); } },
        runScan: async (_u, _t, opts) => { seen = opts; return { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 }; },
      });
    } finally { console.error = origError; }
    assert.equal(seen.diffScope.eligible, false);
  });
});

describe('a one-hop set over the limit is bounded to the nearest neighbours and declared (was: a whole-repo fallback, one_hop_too_large, before the bounded-neighbour scope)', () => {
  const pkg = { path: 'package.json', content: '{"name":"t","version":"1.0.0"}\n' };
  it('bounded-neighbours replaces the one_hop_too_large fallback: 1 changed file, 4 importers, 8 files, limit 2 gives 1 of 4', async () => {
    const lib = { path: 'src/lib.js', content: 'export const x = 1;\n' };
    const users = ['u1', 'u2', 'u3', 'u4'].map((n) => ({ path: `src/${n}.js`, content: `import { x } from './lib.js';\nexport const ${n} = x;\n` }));
    const fileContents = [pkg, lib, ...users, { path: 'src/z1.js', content: 'export const z1 = 1;\n' }, { path: 'src/z2.js', content: 'export const z2 = 1;\n' }];
    const res = await runFullEngine({ suite: 'quick', fileContents, deadlineMs: Date.now() + 60000, diffScope: { base: BASE_SHA, changed: ['src/lib.js'] } });
    assert.equal(res.engineMeta.diffScopeFallback, undefined);
    assert.equal(res.engineMeta.diffScope.scope, 'diff');
    assert.equal(res.engineMeta.diffScope.kind, 'bounded-neighbours');
    assert.equal(res.engineMeta.diffScope.neighboursChecked, 1);
    assert.equal(res.engineMeta.diffScope.neighboursTotal, 4);
    assert.match(res.engineMeta.diffScope.sentence, /1 of 4 one-hop neighbours checked \(nearest by import distance\)/);
  });
  it('a capped tree is diff-scoped and says what was never read; an uncapped one says nothing of a cap', async () => {
    const lib = { path: 'src/lib.js', content: 'export const x = 1;\n' };
    const user = { path: 'src/u1.js', content: "import { x } from './lib.js';\nexport const u1 = x;\n" };
    const filler = Array.from({ length: 20 }, (_, i) => ({ path: `src/f${i}.js`, content: `export const f${i} = ${i};\n` }));
    const base = { suite: 'quick', fileContents: [pkg, lib, user, ...filler], deadlineMs: Date.now() + 60000 };
    const capped = await runFullEngine({ ...base, diffScope: { base: BASE_SHA, changed: ['src/lib.js'], treeCapped: true, filesInTree: 8336 } });
    const d = capped.engineMeta.diffScope;
    assert.equal(d.scope, 'diff');
    assert.equal(d.treeCapped, true);
    assert.equal(d.filesRead, 23);
    assert.equal(d.filesInTree, 8336);
    assert.ok(d.filesNotChecked >= 8336 - 23, 'the never-read files count as not checked');
    assert.match(d.sentence, /over the per-scan file cap: importing or imported files were looked for only among the 23 of 8336 files read, and the other 8313 were never read/);
    const fits = await runFullEngine({ ...base, diffScope: { base: BASE_SHA, changed: ['src/lib.js'] } });
    assert.equal(fits.engineMeta.diffScope.treeCapped, undefined);
    assert.doesNotMatch(fits.engineMeta.diffScope.sentence, /file cap/);
    const payload = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: { status: 'complete', modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0 }], totalIssues: 0, duration: 1, engineMeta: { gateStatus: 'PASSED', diffScope: d } } }).coverage;
    assert.equal(payload && payload.treeCapped, true);
  });
  it('control: the same change in a roomy repository stays diff-scoped', async () => {
    const lib = { path: 'src/lib.js', content: 'export const x = 1;\n' };
    const user = { path: 'src/u1.js', content: "import { x } from './lib.js';\nexport const u1 = x;\n" };
    const filler = Array.from({ length: 20 }, (_, i) => ({ path: `src/f${i}.js`, content: `export const f${i} = ${i};\n` }));
    const res = await runFullEngine({ suite: 'quick', fileContents: [pkg, lib, user, ...filler], deadlineMs: Date.now() + 60000, diffScope: { base: BASE_SHA, changed: ['src/lib.js'] } });
    assert.equal(res.engineMeta.diffScope.scope, 'diff');
  });
});

describe('the status description names the scope', () => {
  const { buildDescription } = require('../website/app/lib/github-callback.js');
  const ds = { scope: 'diff', base: BASE_SHA, filesChecked: 13, changedFiles: 12, neighbourFiles: 1, filesNotChecked: 90, repoWideChecks: { ranWholeTree: ['crossFileTaint', 'deadCode'], notRun: [] }, sentence: 'diff-scoped: 12 changed files and 1 importing or imported file checked; 2 repo-wide checks ran on the whole tree; the other 90 files were outside this scan' };
  const clean = (engineMeta) => ({ status: 'complete', modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0 }], totalIssues: 0, duration: 5, engineMeta: { gateStatus: 'PASSED', ...engineMeta } });

  it('a clean diff-scoped result says diff-scoped, never "All N modules passed", within 140', () => {
    const d = buildDescription(clean({ diffScope: ds }));
    assert.match(d, /diff/i);
    assert.match(d, /12 changed files clean/);
    assert.doesNotMatch(d, /All \d+ modules? passed/);
    assert.ok(d.length <= 140);
  });
  it('control: the same result without a scope still reads "All 1 module passed"', () => {
    assert.match(buildDescription(clean({})), /^All 1 module passed/);
  });
  it('diff-scoped AND partially read: both are stated, with the reason, within 140', () => {
    const r = clean({ diffScope: ds });
    r.coverageTruncated = true; r.filesAnalysed = 200; r.filesInRepo = 6512; r.coverageReason = 'HTTP 404 on 12 blobs';
    const d = buildDescription(r, 'strict');
    assert.match(d, /Diff-scoped/);
    assert.match(d, /Partial: 200 of 6512 files read/);
    assert.ok(d.includes('404'), d);
    assert.ok(d.length <= 140, String(d.length));
    assert.doesNotMatch(d, /All \d+ module/);
  });
  it('a time-cut diff-scoped result keeps "Diff-scoped" and says it was cut', () => {
    const r = clean({ diffScope: ds, gateStatus: 'PARTIAL', deferred: [], budget: { seconds: 240, intended: 4, ran: 1, deferredCount: 3, deferred: [] } });
    const d = buildDescription(r, 'strict');
    assert.match(d, /^Diff-scoped/);
    assert.match(d, /Partial|time budget/i);
    assert.ok(d.length <= 140);
  });
  it('findings on a diff-scoped scan name the scope too', () => {
    const r = { ...clean({ diffScope: ds }), totalIssues: 3, modules: [{ name: 'lint', status: 'passed', checks: 1, issues: 3 }] };
    assert.match(buildDescription(r), /Diff-scoped: 12 changed files 3 issues/);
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
    assert.deepEqual(p.coverage, { scope: 'diff', base: BASE_SHA, attribution: 'none', filesChecked: 6, filesNotChecked: 44, repoWideChecks: diffScope.repoWideChecks });
    assert.equal('readPartial' in p, false);
    assert.equal(p.status, 'passed');
    assert.match(p.summary, /diff-scoped/);
  });

  it('no diff-scope wording anywhere in the payload matches the host\'s read-partial pattern', () => {
    const p = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: scanResult({ diffScope }) });
    assert.doesNotMatch(JSON.stringify(p), /be read from the git host/i);
  });

  it('control: a full scan says scope full, not diff (verdict-coverage.v2: every scan result carries coverage)', () => {
    const p = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: scanResult({}) });
    assert.equal(p.coverage.scope, 'full');
  });

  it('control: a genuine read failure still says readPartial, and the sentence the host matches', () => {
    const readCoverage = { intended: 10, read: 8, unread: 2, byReason: { 'http_503': 2 } };
    const p = buildGluecronPayload({ repository: 'acme/d', sha: 'b'.repeat(40), scanResult: { ...scanResult({ diffScope }), readCoverage } });
    assert.ok(p.readPartial, 'a failed read is still reported as readPartial');
    assert.equal(p.status, 'error', 'the failed-read verdict is an error, whatever the scope');
  });
});

void path;

describe('oversized changes and deletions stay diff-scoped (ADR-020 section 4), with the scope said plainly', () => {
  const pkg = { path: 'package.json', content: '{"name":"t","version":"1.0.0"}\n' };
  const filler = Array.from({ length: 30 }, (_, i) => ({ path: `src/f${i}.js`, content: `export const f${i} = ${i};\n` }));
  const run = (fileContents, diffScope) => runFullEngine({ suite: 'quick', fileContents, deadlineMs: Date.now() + 60000, ...(diffScope ? { diffScope } : {}) });
  const flagged = (res, file) => (res.findings || []).some((f) => f.file === file);

  it('an over-limit change scans every changed file, reports its finding, and the report says so', async () => {
    // 45 files: limit = min(150, 25% of 45) = 11; 13 changed files is over it, and the last file only imports one.
    const changedFiles = Array.from({ length: 13 }, (_, i) => ({ path: `src/c${i}.js`, content: i === 0 ? LOG : `export const c${i} = ${i};\n` }));
    const nearby = { path: 'src/near.js', content: "import { c1 } from './c1.js';\n" + LOG };
    const fc = [pkg, ...filler, ...changedFiles, nearby];
    const changed = changedFiles.map((f) => f.path);
    const diff = await run(fc, { base: BASE_SHA, changed, oversized: true });
    const d = diff.engineMeta.diffScope;
    assert.equal(diff.engineMeta.diffScopeFallback, undefined);
    assert.equal(d.scope, 'diff');
    assert.equal(d.oversized, true);
    assert.equal(d.changedFiles, 13);
    assert.equal(d.neighbourFiles, 0, 'no room left under the limit: neighbours are limited to what fits');
    assert.match(d.sentence, /13 changed files is over the diff-scope limit of 11, so every changed file was scanned and neighbours were limited to 0/);
    assert.ok(flagged(diff, 'src/c0.js'), 'a finding in a changed file is reported');
    assert.ok(!flagged(diff, 'src/near.js'), 'the neighbour that did not fit is outside the scan');
    // Positive control: the same fixture scanned in full reports the same finding.
    const full = await run(fc);
    assert.ok(flagged(full, 'src/c0.js'), 'a full scan of the same fixture finds the same finding');
    assert.ok(flagged(full, 'src/near.js'));
  });

  it('a file importing a deleted path is scanned and its finding reported; a full scan finds the same finding', async () => {
    const importer = { path: 'src/user.js', content: "import { gone } from './gone.js';\nexport const u = gone;\n" + LOG };
    const fc = [pkg, ...filler, importer, { path: 'src/changed.js', content: LOG }];
    const diffScope = { base: BASE_SHA, changed: ['src/changed.js'], deleted: ['src/gone.js'] };
    const diff = await run(fc, diffScope);
    const d = diff.engineMeta.diffScope;
    assert.equal(d.scope, 'diff');
    assert.deepEqual(d.deletedImporters, ['src/user.js']);
    assert.match(d.sentence, /1 file importing a deleted or renamed path scanned/);
    assert.ok(flagged(diff, 'src/user.js'), 'the importer of the deleted file is scanned');
    assert.ok(!flagged(diff, 'src/f3.js'));
    const control = await run(fc, { base: BASE_SHA, changed: ['src/changed.js'] });
    assert.equal(control.engineMeta.diffScope.deletedImporters, undefined, 'control: without the deleted path the importer is not pulled in');
    assert.ok(!flagged(control, 'src/user.js'));
    const full = await run(fc);
    assert.ok(flagged(full, 'src/user.js'), 'a full scan of the same fixture finds the same finding');
  });

  it('the report names the deleted non-JS paths whose importers were not looked for', async () => {
    const fc = [pkg, ...filler, { path: 'src/changed.js', content: LOG }];
    const res = await run(fc, { base: BASE_SHA, changed: ['src/changed.js'], deleted: ['svc/gone.py', 'src/gone.js'], deletedNotLookedFor: ['svc/gone.py'] });
    const d = res.engineMeta.diffScope;
    assert.deepEqual(d.deletedNotLookedFor, ['svc/gone.py']);
    assert.match(d.sentence, /importers of 1 deleted non-JS file were not looked for: svc\/gone\.py/);
    const control = await run(fc, { base: BASE_SHA, changed: ['src/changed.js'], deleted: ['src/gone.js'] });
    assert.equal(control.engineMeta.diffScope.deletedNotLookedFor, undefined);
    assert.doesNotMatch(control.engineMeta.diffScope.sentence, /not looked for/);
  });

  it('a deleted-path importer that is itself changed is not counted twice', async () => {
    const fc = [pkg, ...filler, { path: 'src/user.js', content: "import './gone.js';\n" + LOG }];
    const res = await run(fc, { base: BASE_SHA, changed: ['src/user.js'], deleted: ['src/gone.js'] });
    assert.equal(res.engineMeta.diffScope.deletedImporters, undefined);
    assert.equal(res.engineMeta.diffScope.changedFiles, 1);
  });
});
