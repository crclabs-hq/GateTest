// ============================================================================
// Module-scoped scans: metadata.modules / metadata.ref reach the engine
// ============================================================================
// The forensic API enqueues an `api` row with metadata.modules and
// metadata.ref. The worker used to ignore both and run the whole tier. These
// tests pin the thread: worker -> runScan opts -> runFullEngine({modules}),
// an unknown name fails the job, and the result records which modules ran.
// Every positive has its control: absent modules/ref leaves runScan's call
// exactly as it was (two arguments).
// ============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { runWorkerTick } = require(lib('scan-worker.js'));
const { validateModuleList, scopedModulesMeta, runFullEngine } = require(lib('cli-engine-runner.js'));
const { makeTempDir } = require('./helpers/tmp-dir');

const SQL = Object.assign(async () => [], { query: async () => [] });

function makeQueueStore(job) {
  const calls = { markDone: [], markFailed: [], markNotChecked: [] };
  return {
    calls,
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => job,
    markDone: async (id, result) => { calls.markDone.push({ id, result }); return { updated: true, stale: false }; },
    markFailed: async (id, err, willRetry) => { calls.markFailed.push({ id, err: String(err), willRetry }); return { updated: true, stale: false }; },
    markNotChecked: async (id, reason) => { calls.markNotChecked.push({ id, reason }); return { updated: true, stale: false }; },
  };
}

function makeUsageStore() {
  return {
    resolveAccountKey: () => 'apikey:k1',
    aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }),
    countBlockingFindings: () => 0,
    recordUsage: async () => ({ id: 1 }),
  };
}

function job(metadata) {
  return {
    id: 7, event_id: 'evt-7', repository: 'alice/webapp', sha: 'a'.repeat(40), ref: 'refs/heads/main',
    pull_request_number: null, attempts: 1, host: 'api', triggered_by: 'api_key:k1', metadata,
  };
}

async function tick(metadata) {
  const qs = makeQueueStore(job(metadata));
  const runs = [];
  const result = await runWorkerTick({
    sql: SQL,
    queueStore: qs,
    runScan: async (...args) => {
      runs.push(args);
      return { status: 'complete', modules: [{ name: 'secrets', status: 'passed', checks: 1, issues: 0, duration: 1 }], totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 5 };
    },
    sendCallback: async () => {},
    usageStore: makeUsageStore(),
  });
  return { qs, runs, result };
}

describe('worker threads metadata.modules and metadata.ref into runScan', () => {
  it('a modules list and a ref reach runScan as opts', async () => {
    const { runs, qs } = await tick({ url: 'https://github.com/alice/webapp', modules: ['secrets', 'syntax'], ref: 'release/1.2' });
    assert.strictEqual(runs.length, 1);
    assert.deepStrictEqual(runs[0][2], { modules: ['secrets', 'syntax'], ref: 'release/1.2' });
    assert.strictEqual(qs.calls.markDone.length, 1);
  });

  it('control: no modules and no ref leaves the runScan call exactly two arguments', async () => {
    const { runs } = await tick({ url: 'https://github.com/alice/webapp' });
    assert.strictEqual(runs.length, 1);
    assert.strictEqual(runs[0].length, 2, 'unchanged for every existing caller');
  });

  it('control: a null ref (the forensic route sends null when none was given) pins nothing', async () => {
    const { runs } = await tick({ url: 'https://github.com/alice/webapp', ref: null, modules: ['secrets'] });
    assert.deepStrictEqual(runs[0][2], { modules: ['secrets'] });
  });

  it('an unknown module name fails the job terminally; runScan never runs', async () => {
    const { runs, qs, result } = await tick({ url: 'https://github.com/alice/webapp', modules: ['secrets', 'noSuchModule'] });
    assert.strictEqual(runs.length, 0, 'a different, wider scan must not run under this label');
    assert.strictEqual(qs.calls.markDone.length, 0);
    assert.strictEqual(qs.calls.markFailed.length, 1);
    assert.strictEqual(qs.calls.markFailed[0].willRetry, false);
    assert.match(qs.calls.markFailed[0].err, /unknown module\(s\): noSuchModule/);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.terminal, true);
  });

  it('a module the hosted engine refuses to run (executes customer code) fails the job', async () => {
    const { runs, qs } = await tick({ url: 'https://github.com/alice/webapp', modules: ['unitTests'] });
    assert.strictEqual(runs.length, 0);
    assert.match(qs.calls.markFailed[0].err, /not runnable on the hosted engine: unitTests/);
  });

  it('an empty or non-array modules value fails the job (never silently the whole tier)', async () => {
    for (const modules of [[], 'secrets', [42]]) {
      const { runs, qs } = await tick({ url: 'https://github.com/alice/webapp', modules });
      assert.strictEqual(runs.length, 0);
      assert.strictEqual(qs.calls.markFailed.length, 1);
    }
  });

  it('a bad ref fails the job instead of falling back to HEAD', async () => {
    const { runs, qs } = await tick({ url: 'https://github.com/alice/webapp', ref: 'main; rm -rf /' });
    assert.strictEqual(runs.length, 0);
    assert.match(qs.calls.markFailed[0].err, /metadata\.ref/);
  });
});

describe('validateModuleList (the engine registry is the only list)', () => {
  it('accepts registry names and de-duplicates', () => {
    assert.deepStrictEqual(validateModuleList(['secrets', 'syntax', 'secrets']), { ok: true, modules: ['secrets', 'syntax'] });
  });
  it('names every unknown module', () => {
    const r = validateModuleList(['secrets', 'a1', 'b2']);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /a1, b2/);
  });
  it('a name in an injected list is accepted (control for the unknown case)', () => {
    assert.strictEqual(validateModuleList(['forensicStub'], ['forensicStub']).ok, true);
    assert.strictEqual(validateModuleList(['forensicStub'], ['secrets']).ok, false);
  });
});

describe('the recorded result lists the modules that ran', () => {
  it('scopedModulesMeta: ran vs not checked, and a not-installed module is never "ran"', () => {
    const raw = [
      { module: 'secrets', status: 'passed', checks: [{ name: 'x', passed: true }] },
      { module: 'forensicStub', status: 'failed', checks: [{ name: 'module:not-registered', passed: false }] },
    ];
    const meta = scopedModulesMeta(['secrets', 'forensicStub', 'syntax'], raw, []);
    assert.deepStrictEqual(meta.modulesRan, ['secrets']);
    assert.deepStrictEqual(meta.modulesNotChecked, ['forensicStub', 'syntax']);
    assert.deepStrictEqual(meta.modulesRequested, ['secrets', 'forensicStub', 'syntax']);
  });

  it('scopedModulesMeta: a budget-deferred module is not checked', () => {
    const raw = [{ module: 'secrets', status: 'passed', checks: [] }, { module: 'syntax', status: 'passed', checks: [] }];
    const meta = scopedModulesMeta(['secrets', 'syntax'], raw, [{ module: 'syntax', reason: 'budget' }]);
    assert.deepStrictEqual(meta.modulesRan, ['secrets']);
    assert.deepStrictEqual(meta.modulesNotChecked, ['syntax']);
  });

  it('runFullEngine({modules}) runs ONLY those modules and records them; absent runs the suite', async () => {
    const files = [
      { path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' },
      { path: 'index.js', content: 'module.exports = 1;\n' },
    ];
    const parent = makeTempDir('scan-worker-modules-');
    const scoped = await runFullEngine({ fileContents: files, suite: 'quick', workspaceParent: parent, modules: ['secrets'] });
    assert.deepStrictEqual(scoped.modules.map((m) => m.name), ['secrets'], 'only the named module ran');
    assert.deepStrictEqual(scoped.engineMeta.modulesRan, ['secrets']);
    assert.deepStrictEqual(scoped.engineMeta.modulesNotChecked, []);

    const suiteRun = await runFullEngine({ fileContents: files, suite: 'quick', workspaceParent: parent });
    assert.ok(suiteRun.modules.length > 1, 'control: without modules the whole suite runs');
    assert.strictEqual('modulesRan' in suiteRun.engineMeta, false, 'control: the suite result carries no scoped fields');

    await assert.rejects(
      runFullEngine({ fileContents: files, workspaceParent: parent, modules: ['noSuchModule'] }),
      /unknown module/,
    );
    assert.deepStrictEqual(fs.readdirSync(parent), [], 'workspaces cleaned up');
  });
});
