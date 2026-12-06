'use strict';

/**
 * D-AS (2026-12-05) — Tiered hosted scan time budgets and tier-derived stuck-scan thresholds.
 *
 * Control-pair verification:
 *   1. Exact budgets per canonical tier, aliases, and safe Quick fallback for unknown/missing inputs.
 *   2. Stuck-scan threshold strictly exceeds each tier's budget AND covers load + module + kill grace.
 *   3. `reclaimStuck` and `countRunning` SQL evaluate per-row tier from `metadata->>'tier'` /
 *      `metadata->>'suite'` so a genuinely stalled Quick scan is reclaimed promptly (past 600 s)
 *      while a legitimate Forensic scan (900 s budget / 1260 s stuck threshold) is never killed early.
 *   4. `scan-executor.ts` (`runScan` & `runScanDirect`) and `scan-worker-process.js` (`runJobInChild`)
 *      wire `getHostedScanBudgetMs(tier)` and `limitsForTier(tier)` end-to-end.
 */

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');

const queueStore = require('../website/app/lib/scan-queue-store.js');
const hostedBudget = require('../website/app/lib/hosted-budget.js');
const workerProcess = require('../website/app/lib/scan-worker-process.js');
const scanWorkerEntry = require('../scripts/scan-worker.js');

const {
  HOSTED_SCAN_BUDGET_MS,
  HOSTED_LOAD_ALLOWANCE_MS,
  STUCK_MARGIN_MINUTES,
  STUCK_GRACE_MS,
  STUCK_RUNNING_MINUTES,
  TIER_SCAN_BUDGET_MS,
  getHostedScanBudgetMs,
  getStuckScanThresholdMs,
  getStuckScanThresholdMinutes,
  reclaimStuck,
  countRunning,
} = queueStore;

const WORKER_KILL_GRACE_MS = 150_000;

function makeCaptureSql(rows = []) {
  const calls = [];
  const sql = async (strings, ...values) => {
    calls.push({ text: strings.join('?'), values });
    return rows;
  };
  sql.calls = calls;
  return sql;
}

/**
 * Evaluate the exact Postgres per-row threshold expression bound by reclaimStuck / countRunning:
 *   COALESCE((tierMap ->> lower(COALESCE(NULLIF(btrim(metadata->>'tier'), ''), NULLIF(btrim(metadata->>'suite'), ''), '')))::int, fallback)
 */
function evalRowThresholdMinutes(tierMap, fallbackMinutes, metadata) {
  const rawTier = metadata && typeof metadata.tier === 'string' ? metadata.tier.trim() : '';
  const rawSuite = metadata && typeof metadata.suite === 'string' ? metadata.suite.trim() : '';
  const key = (rawTier || rawSuite || '').toLowerCase();
  if (key && Object.prototype.hasOwnProperty.call(tierMap, key)) {
    return Number(tierMap[key]);
  }
  return fallbackMinutes;
}

describe('D-AS — tiered hosted scan budgets (exact values & aliases)', () => {
  it('exports backwards-compatible HOSTED_SCAN_BUDGET_MS=240_000 and canonical TIER_SCAN_BUDGET_MS from both modules', () => {
    assert.strictEqual(HOSTED_SCAN_BUDGET_MS, 240_000);
    assert.strictEqual(hostedBudget.HOSTED_SCAN_BUDGET_MS, 240_000);
    assert.deepStrictEqual(TIER_SCAN_BUDGET_MS, {
      quick: 240_000,
      full: 300_000,
      scan_fix: 600_000,
      forensic: 900_000,
    });
    assert.strictEqual(TIER_SCAN_BUDGET_MS, hostedBudget.TIER_SCAN_BUDGET_MS);
    assert.strictEqual(getHostedScanBudgetMs, hostedBudget.getHostedScanBudgetMs);
    assert.strictEqual(getStuckScanThresholdMs, hostedBudget.getStuckScanThresholdMs);
  });

  it('returns exact millisecond budgets for every canonical tier and supported alias', () => {
    // Quick / free / default
    for (const t of ['quick', 'QUICK', ' quick ', 'free', 'deterministic', 'quick_shadow', 'web', 'wp', 'standard']) {
      assert.strictEqual(getHostedScanBudgetMs(t), 240_000, `tier ${JSON.stringify(t)} -> 240s`);
    }
    // Full
    for (const t of ['full', 'FULL', ' full ']) {
      assert.strictEqual(getHostedScanBudgetMs(t), 300_000, `tier ${JSON.stringify(t)} -> 300s`);
    }
    // Scan+Fix and aliases
    for (const t of ['scan_fix', 'scan+fix', 'scan-fix', 'fix', 'SCAN+FIX', ' Scan_Fix ']) {
      assert.strictEqual(getHostedScanBudgetMs(t), 600_000, `tier ${JSON.stringify(t)} -> 600s`);
    }
    // Forensic and nuclear alias
    for (const t of ['forensic', 'nuclear', 'FORENSIC', ' Nuclear ']) {
      assert.strictEqual(getHostedScanBudgetMs(t), 900_000, `tier ${JSON.stringify(t)} -> 900s`);
    }
  });

  it('CONTROL — unknown, missing, non-string, and prototype-property inputs default safely to Quick (240s)', () => {
    for (const bad of [undefined, null, '', '   ', 'enterprise', 'unlimited', 999, {}, [], '__proto__', 'constructor', 'toString']) {
      assert.strictEqual(getHostedScanBudgetMs(bad), 240_000, `bad input ${String(bad)} -> 240s`);
      assert.strictEqual(getStuckScanThresholdMs(bad), 600_000, `bad input ${String(bad)} -> 600s stuck`);
    }
  });
});

describe('D-AS — stuck-scan thresholds derived from tier budgets (headroom invariants)', () => {
  it('stuck threshold is strictly above budget and covers load + in-flight module + kill grace for every tier', () => {
    assert.strictEqual(STUCK_GRACE_MS, STUCK_MARGIN_MINUTES * 60_000);
    assert.strictEqual(STUCK_RUNNING_MINUTES, 10);

    const expected = [
      ['quick', 240_000, 600_000, 10],
      ['full', 300_000, 660_000, 11],
      ['scan_fix', 600_000, 960_000, 16],
      ['scan+fix', 600_000, 960_000, 16],
      ['forensic', 900_000, 1_260_000, 21],
      ['nuclear', 900_000, 1_260_000, 21],
    ];
    for (const [tier, wantBudget, wantStuckMs, wantStuckMin] of expected) {
      const budget = getHostedScanBudgetMs(tier);
      const stuckMs = getStuckScanThresholdMs(tier);
      const stuckMin = getStuckScanThresholdMinutes(tier);
      const wallMs = hostedBudget.workerWallClockMs(tier);

      assert.strictEqual(budget, wantBudget, `${tier} budget`);
      assert.strictEqual(stuckMs, wantStuckMs, `${tier} stuck ms`);
      assert.strictEqual(stuckMin, wantStuckMin, `${tier} stuck minutes`);
      assert.ok(stuckMs > budget, `${tier}: stuck threshold strictly exceeds budget`);
      assert.ok(
        wallMs + WORKER_KILL_GRACE_MS < stuckMs,
        `${tier}: load(${HOSTED_LOAD_ALLOWANCE_MS}) + budget(${budget}) + inflight + killGrace(${WORKER_KILL_GRACE_MS}) < stuck(${stuckMs})`
      );
    }

    // Monotonic tier progression
    assert.ok(getStuckScanThresholdMs('quick') < getStuckScanThresholdMs('full'));
    assert.ok(getStuckScanThresholdMs('full') < getStuckScanThresholdMs('scan_fix'));
    assert.ok(getStuckScanThresholdMs('scan_fix') < getStuckScanThresholdMs('forensic'));
  });
});

describe('D-AS — reclaimStuck and countRunning per-row SQL control pairs', () => {
  it('reclaimStuck binds per-tier threshold JSONB map and Quick fallback, evaluating each row by its own tier', async () => {
    const sql = makeCaptureSql([]);
    await reclaimStuck(sql);
    assert.strictEqual(sql.calls.length, 1);

    const { text, values } = sql.calls[0];
    assert.match(text, /started_at < NOW\(\) - make_interval\(mins => COALESCE\(/);
    assert.match(text, /metadata->>'tier'/);
    assert.match(text, /metadata->>'suite'/);

    const tierMap = JSON.parse(values[0]);
    const fallbackMinutes = values[1];
    assert.strictEqual(fallbackMinutes, STUCK_RUNNING_MINUTES);
    assert.strictEqual(tierMap.quick, 10);
    assert.strictEqual(tierMap.full, 11);
    assert.strictEqual(tierMap.scan_fix, 16);
    assert.strictEqual(tierMap['scan+fix'], 16);
    assert.strictEqual(tierMap.forensic, 21);
    assert.strictEqual(tierMap.nuclear, 21);

    const isReclaimedAtSeconds = (ageSeconds, metadata) =>
      ageSeconds > evalRowThresholdMinutes(tierMap, fallbackMinutes, metadata) * 60;

    // 450s (7.5 min): forensic (900s budget / 1260s threshold) is NOT reclaimed;
    // quick is still within its 600s load+budget+grace window (240s + 360s) so a slow legitimate quick is not killed early.
    assert.strictEqual(isReclaimedAtSeconds(450, { tier: 'forensic' }), false, '450s forensic is NOT reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(450, { suite: 'nuclear' }), false, '450s nuclear is NOT reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(450, { tier: 'quick' }), false, '450s quick inside 600s headroom is NOT reclaimed');

    // CONTROL PAIR at 660s (11 min): past Quick's 600s stuck threshold, well inside Forensic's 900s budget & 1260s threshold!
    assert.strictEqual(isReclaimedAtSeconds(660, { tier: 'quick' }), true, '660s quick IS reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(660, null), true, '660s untiered/default row IS reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(660, { tier: 'forensic' }), false, '660s forensic is NOT reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(660, { suite: 'nuclear' }), false, '660s nuclear (via suite) is NOT reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(660, { tier: 'scan_fix' }), false, '660s scan_fix is NOT reclaimed');

    // 700s (11.67 min): Quick and Full reclaimed; Scan+Fix and Forensic protected.
    assert.strictEqual(isReclaimedAtSeconds(700, { tier: 'full' }), true, '700s full IS reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(700, { tier: 'scan+fix' }), false, '700s scan+fix is NOT reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(700, { tier: 'forensic' }), false, '700s forensic is NOT reclaimed');

    // 1000s (16.67 min): Scan+Fix reclaimed; Forensic (1260s) still protected.
    assert.strictEqual(isReclaimedAtSeconds(1000, { tier: 'scan_fix' }), true, '1000s scan_fix IS reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(1000, { tier: 'forensic' }), false, '1000s forensic is NOT reclaimed');

    // 1320s (22 min): stalled Forensic IS eventually reclaimed.
    assert.strictEqual(isReclaimedAtSeconds(1320, { tier: 'forensic' }), true, '1320s forensic IS reclaimed');
    assert.strictEqual(isReclaimedAtSeconds(1320, { tier: '', suite: 'nuclear' }), true, '1320s empty-tier + nuclear-suite IS reclaimed');
  });

  it('countRunning uses the same per-tier thresholds so deploy drain does not orphan an active 12-min Forensic scan', async () => {
    const sql = makeCaptureSql([{ n: 1 }]);
    const n = await countRunning(sql);
    assert.strictEqual(n, 1);

    const { text, values } = sql.calls[0];
    assert.match(text, /started_at > NOW\(\) - make_interval\(mins => COALESCE\(/);
    const tierMap = JSON.parse(values[0]);
    const fallbackMinutes = values[1];

    const isActiveAtSeconds = (ageSeconds, metadata) =>
      ageSeconds < evalRowThresholdMinutes(tierMap, fallbackMinutes, metadata) * 60;

    assert.strictEqual(isActiveAtSeconds(720, { tier: 'forensic' }), true, '12-min Forensic scan counts as active');
    assert.strictEqual(isActiveAtSeconds(720, { tier: 'quick' }), false, '12-min Quick scan is orphaned');
  });
});

describe('D-AS — scan-executor.ts and scan-worker-process.js wire tiered budgets end-to-end', () => {
  const capturedDeadlines = [];
  let runScan;
  let runScanDirect;

  before(() => {
    ({ runScan, runScanDirect } = loadTsTree('app/lib/scan-executor.ts', {
      './db': { getDb: () => { throw new Error('no db in unit test'); } },
      './gluecron-client': { // retired-ok: literal module filename compatibility stub
        loadRepoFiles: async () => ({
          paths: ['index.js'],
          fileContents: [{ path: 'index.js', content: 'export const x = 1;\n' }],
          truncated: false,
        }),
        loadGitlabRepoFiles: async () => ({
          paths: ['index.js'],
          fileContents: [{ path: 'index.js', content: 'export const x = 1;\n' }],
          truncated: false,
        }),
        resolveRepoAuth: async () => ({ token: 'tok', source: 'test' }),
        isRepoNotFound: () => false,
      },
      './scan-engine-dispatch': {
        CLI_ENGINE_TIERS: new Set(['quick', 'deterministic', 'full', 'scan_fix', 'nuclear']),
        runEngineForTier: async (input) => {
          capturedDeadlines.push({ tier: input.tier, deadlineMs: input.deadlineMs, now: Date.now() });
          return {
            modules: [{ name: 'syntax', status: 'passed', checks: 1, issues: 0, duration: 1 }],
            totalIssues: 0,
            engineUsed: 'cli',
            findings: [],
            engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
          };
        },
      },
    }));
  });

  it('runScan gives each tier its D-AS engineBudgetMs (240s / 300s / 600s / 900s)', async () => {
    for (const [tier, expectedBudget] of [
      ['quick', 240_000],
      ['deterministic', 240_000],
      ['full', 300_000],
      ['scan_fix', 600_000],
      ['nuclear', 900_000],
    ]) {
      const res = await runScan('https://github.com/acme/demo', tier);
      assert.strictEqual(res.status, 'complete', `${tier} completes`);
      assert.strictEqual(res.engineMeta.engineBudgetMs, expectedBudget, `runScan(${tier}) engineBudgetMs === ${expectedBudget}`);
    }
  });

  it('runScanDirect passes a 900s deadline for nuclear vs a 240s deadline for quick', async () => {
    capturedDeadlines.length = 0;
    const files = [{ path: 'index.js', content: 'export const a = 1;\n' }];

    await runScanDirect(files, 'quick', 'demo');
    await runScanDirect(files, 'nuclear', 'demo');

    const [quickCall, nuclearCall] = capturedDeadlines;
    const quickRemaining = quickCall.deadlineMs - quickCall.now;
    const nuclearRemaining = nuclearCall.deadlineMs - nuclearCall.now;

    assert.ok(quickRemaining > 235_000 && quickRemaining <= 240_000, `quick deadline ~240s (got ${quickRemaining}ms)`);
    assert.ok(nuclearRemaining > 895_000 && nuclearRemaining <= 900_000, `nuclear deadline ~900s (got ${nuclearRemaining}ms)`);
  });

  it('scan-worker-process.js runJobInChild scales wallClockMs by tier while preserving custom limits', async () => {
    const sent = [];
    const transport = {
      kind: 'local',
      exchange: async (doc, limits) => {
        sent.push({ doc, limits });
        return { text: JSON.stringify({ ok: true, result: { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 } }) };
      },
    };

    const baseJob = { host: 'github', repository: 'acme/repo', sha: 'a'.repeat(40), base_sha: null };
    await workerProcess.runJobInChild({ job: { ...baseJob, metadata: { tier: 'quick' } }, token: 't', runnerPath: '/r', transport, requireWall: false });
    await workerProcess.runJobInChild({ job: { ...baseJob, metadata: { tier: 'forensic' } }, token: 't', runnerPath: '/r', transport, requireWall: false });
    await workerProcess.runJobInChild({ job: { ...baseJob, metadata: { tier: 'forensic' } }, token: 't', runnerPath: '/r', transport, requireWall: false, limits: { ...workerProcess.DEFAULT_LIMITS, wallClockMs: 12_345 } });

    assert.strictEqual(sent[0].limits.wallClockMs, 420_000, 'quick wallClockMs = 240s + 90s + 90s');
    assert.strictEqual(sent[1].limits.wallClockMs, 1_080_000, 'forensic wallClockMs = 900s + 90s + 90s');
    assert.strictEqual(sent[1].doc.tier, 'nuclear', 'forensic maps to canonical executor tier nuclear');
    assert.ok(sent[1].limits.wallClockMs + WORKER_KILL_GRACE_MS < getStuckScanThresholdMs('forensic'));
    assert.strictEqual(sent[2].limits.wallClockMs, 12_345, 'caller-supplied custom limits are preserved');
  });

  it('REGRESSION — scan-executor normalises forensic -> nuclear (900s) and aliases in runScan, runScanDirect, and runGitlabScan (never downgraded to quick)', async () => {
    capturedDeadlines.length = 0;
    const ghRes = await runScan('https://github.com/acme/demo', 'forensic');
    assert.strictEqual(ghRes.status, 'complete');
    assert.strictEqual(ghRes.engineMeta.engineBudgetMs, 900_000);
    assert.strictEqual(capturedDeadlines.at(-1).tier, 'nuclear');

    const glRes = await runScan('https://gitlab.com/acme/demo', '  FORENSIC  ');
    assert.strictEqual(glRes.status, 'complete');
    const glCall = capturedDeadlines.at(-1);
    assert.strictEqual(glCall.tier, 'nuclear');
    assert.ok(glCall.deadlineMs - glCall.now > 895_000 && glCall.deadlineMs - glCall.now <= 900_000);

    const directFiles = [{ path: 'index.js', content: 'export const a = 1;\n' }];
    for (const [input, wantTier, wantBudget] of [
      ['forensic', 'nuclear', 900_000],
      ['scan+fix', 'scan_fix', 600_000],
      ['scan-fix', 'scan_fix', 600_000],
      ['  FULL  ', 'full', 300_000],
      ['deterministic', 'deterministic', 240_000],
      ['bogus', 'quick', 240_000],
      ['__proto__', 'quick', 240_000],
    ]) {
      capturedDeadlines.length = 0;
      await runScanDirect(directFiles, input, 'demo');
      const call = capturedDeadlines[0];
      assert.strictEqual(call.tier, wantTier, `runScanDirect(${JSON.stringify(input)}) tier`);
      const remaining = call.deadlineMs - call.now;
      assert.ok(remaining > wantBudget - 5_000 && remaining <= wantBudget, `runScanDirect(${JSON.stringify(input)}) budget ~${wantBudget}ms (got ${remaining}ms)`);
    }
  });

  it('REGRESSION — scan-worker-process maps non-executor suite labels / whitespace / non-strings to deterministic (never quick), while forensic -> nuclear + 1080s', async () => {
    const sent = [];
    const transport = {
      kind: 'local',
      exchange: async (doc, limits) => {
        sent.push({ doc, limits });
        return { text: JSON.stringify({ ok: true, result: { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 } }) };
      },
    };
    const baseJob = { host: 'github', repository: 'acme/repo', sha: 'b'.repeat(40), base_sha: null };

    const deterministicCases = [
      { metadata: { suite: 'web' } },
      { metadata: { suite: 'wp' } },
      { metadata: { tier: '   ' } },
      { metadata: { tier: 123 } },
      { metadata: { tier: { bad: true } } },
      { metadata: { tier: '__proto__' } },
      { metadata: { tier: 'constructor' } },
      { metadata: null },
    ];
    for (const patch of deterministicCases) {
      await workerProcess.runJobInChild({ job: { ...baseJob, ...patch }, token: 't', runnerPath: '/r', transport, requireWall: false });
      const last = sent.at(-1);
      assert.strictEqual(last.doc.tier, 'deterministic', `case ${JSON.stringify(patch)} -> deterministic`);
      assert.strictEqual(last.limits.wallClockMs, 420_000, `case ${JSON.stringify(patch)} -> 420s`);
    }

    for (const [patch, wantTier, wantWall] of [
      [{ metadata: { tier: 'forensic' } }, 'nuclear', 1_080_000],
      [{ metadata: { tier: '  ', suite: 'forensic' } }, 'nuclear', 1_080_000],
      [{ metadata: { tier: 999, suite: 'scan+fix' } }, 'scan_fix', 780_000],
      [{ metadata: { tier: 'FULL' } }, 'full', 480_000],
    ]) {
      await workerProcess.runJobInChild({ job: { ...baseJob, ...patch }, token: 't', runnerPath: '/r', transport, requireWall: false });
      const last = sent.at(-1);
      assert.strictEqual(last.doc.tier, wantTier, `case ${JSON.stringify(patch)} -> ${wantTier}`);
      assert.strictEqual(last.limits.wallClockMs, wantWall, `case ${JSON.stringify(patch)} -> ${wantWall}ms`);
      assert.strictEqual(last.doc.wallClockMs, wantWall, `doc.wallClockMs matches limits for ${wantTier}`);
    }
  });

  it('REGRESSION — scripts/scan-worker.js child permits 480s/780s/1080s wallClockMs and caps >1080s safely', () => {
    const { resolveChildWallClockMs, DEFAULT_CHILD_WALL_CLOCK_MS, MAX_CHILD_WALL_CLOCK_MS } = scanWorkerEntry;
    assert.strictEqual(DEFAULT_CHILD_WALL_CLOCK_MS, 420_000);
    assert.strictEqual(MAX_CHILD_WALL_CLOCK_MS, 1_080_000);

    // Tiered and explicit smaller limits are honoured without truncation to 330s
    for (const ms of [1_500, 420_000, 480_000, 780_000, 1_080_000]) {
      assert.strictEqual(resolveChildWallClockMs(JSON.stringify({ wallClockMs: ms })), ms, `wallClockMs=${ms}`);
    }
    // Excessive values are capped at the Forensic ceiling (1_080_000 ms)
    assert.strictEqual(resolveChildWallClockMs(JSON.stringify({ wallClockMs: 1_080_001 })), 1_080_000);
    assert.strictEqual(resolveChildWallClockMs(JSON.stringify({ wallClockMs: 9_999_999 })), 1_080_000);

    // Missing, non-positive, non-finite, or malformed inputs fall back safely to Quick (420s)
    for (const raw of ['{}', 'not-json', '{"wallClockMs":0}', '{"wallClockMs":-5}', '{"wallClockMs":"bad"}', '{"wallClockMs":null}']) {
      assert.strictEqual(resolveChildWallClockMs(raw), 420_000, `fallback for ${raw}`);
    }
  });
});
