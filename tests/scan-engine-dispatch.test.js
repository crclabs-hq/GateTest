'use strict';

// SCAN ENGINE DISPATCH — every hosted scan path must run the REAL engine.
//
// Found 2026-08-18: only /api/scan/run bridged to the 121-module CLI engine.
// The worker tick (every GitHub App / Gluecron push, every Continuous
// subscriber), the Stripe webhook (every paid one-time scan bought through
// checkout) and /api/v1/scan ran the 23-module in-memory `runTier` on a
// 50-file sample. These tests pin the single dispatch point and the tier
// semantics so the paths cannot drift apart again.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { AI_MODULE_NAMES } = require('./helpers/ai-module-names.js');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

describe('scan-engine-dispatch — the one place engine choice lives', () => {
  const src = read('website/app/lib/scan-engine-dispatch.ts');

  it('AI_ENGINE_MODULES lists exactly the scan modules that call Anthropic (derived from src/)', () => {
    const m = /(?:export\s+)?const AI_ENGINE_MODULES[^=]*=\s*\[([\s\S]*?)\];/.exec(src);
    assert.ok(m, 'AI_ENGINE_MODULES array missing');
    const listed = [...m[1].matchAll(/["']([A-Za-z0-9_]+)["']/g)].map((x) => x[1]).sort();
    assert.deepStrictEqual(listed, AI_MODULE_NAMES,
      'AI_ENGINE_MODULES must equal the set of registry modules whose scan path calls api.anthropic.com — the deterministic every-push tier skips these and must never leak spend when a new AI module lands');
  });

  it('CLI-engine tiers are quick + deterministic + full + scan_fix + nuclear; only quick_shadow stays in-memory', () => {
    // 2026-09-13: the free preview and the $29 Quick Scan moved onto the real
    // engine. The in-memory runTier had judged expressjs/express's config-only
    // .npmrc a committed credential (blocking) while the CLI passed the repo
    // with 0 blocking findings — the first thing a prospect saw contradicted
    // the /precision page. See tests/preview-engine.test.js for the control pair.
    assert.match(src, /CLI_ENGINE_TIERS[^=]*=\s*new Set\(\["quick", "deterministic", "full", "scan_fix", "nuclear"\]\)/);
    assert.match(src, /skipModulesForTier[\s\S]*tier === "deterministic" \? \[\.\.\.AI_ENGINE_MODULES\] : \[\]/);
    assert.match(src, /tier === "nuclear"\) return "nuclear";\s*if \(tier === "quick"\) return "quick";\s*return "full";/);
  });
});

describe('every hosted scan path dispatches through runEngineForTier', () => {
  it('scan-executor (worker tick, Stripe job, /api/v1/scan) no longer calls runTier directly', () => {
    const src = read('website/app/lib/scan-executor.ts');
    assert.match(src, /import \{ runEngineForTier, CLI_ENGINE_TIERS[^}]*\} from "\.\/scan-engine-dispatch"/);
    assert.doesNotMatch(src, /\brunTier\(/, 'scan-executor must not bypass the dispatcher');
    assert.match(src, /loadRepoFiles\(owner, repo, ref, token/, 'must read the WHOLE repo via the archive loader');
    assert.doesNotMatch(src, /MAX_FILES_TO_READ = 50/, 'the 50-file sample cap is gone');
    assert.match(src, /ENGINE_MAX_FILES = 4000/);
  });

  it('/api/scan/run uses the same dispatcher and loader (no inline engine selection)', () => {
    const src = read('website/app/api/scan/run/route.ts');
    assert.match(src, /runEngineForTier\(\{/);
    assert.match(src, /loadRepoFiles\(owner, repo, "HEAD", token/);
    assert.doesNotMatch(src, /require\("@\/app\/lib\/cli-engine-runner"\)/, 'engine bridging belongs in scan-engine-dispatch, not the route');
    assert.doesNotMatch(src, /MAX_FILES_TO_READ = 50/);
    assert.match(src, /coverage: \{[\s\S]*filesAnalysed/, 'the response must say how much of the repo was analysed');
  });

  it('runScan scans the pushed SHA, and the worker passes it', () => {
    const exec = read('website/app/lib/scan-executor.ts');
    assert.match(exec, /opts: \{ ref\?: string; baseRef\?: string; enforceBudget\?: boolean \} = \{\}/);
    const worker = read('website/app/lib/scan-worker.js');
    assert.match(worker, /runScan\(repoUrl, scanTier, \{ ref: job\.sha \|\| undefined, baseRef: job\.base_sha \|\| undefined, enforceBudget: true \}\)/);
  });

  // GT-3.1 / GT-3.12: the scan time budget is enforced ONLY where the surface
  // renders "partial, not a pass": the worker's repo-host job (gate-verdict.js),
  // its api-host job (GET /api/v1/scans/:id `partial` / `checked`) and the paid
  // /api/scan/run (`partial` / `checked`, the scan page). Trace of the flag:
  // scan-worker.js runScan(..., {enforceBudget:true}) -> scan-executor.ts
  // runScan -> runEngineForTier({enforceBudget}) -> scan-engine-dispatch.ts
  // runFullEngine({enforceBudget}) -> cli-engine-runner.js (engine budgetMs).
  it('the worker path threads enforceBudget all the way to runFullEngine', () => {
    const worker = read('website/app/lib/scan-worker.js');
    assert.strictEqual((worker.match(/enforceBudget: true/g) || []).length, 2, 'the repo-host job and the api-host job (GT-3.12 renders the cut on GET /api/v1/scans/:id)');
    assert.match(worker, /runScan\(targetUrl, tier, \{ enforceBudget: true \}\)/, 'the api-host job');
    const exec = read('website/app/lib/scan-executor.ts');
    assert.match(exec, /const enforceBudget = opts\.enforceBudget === true;/);
    assert.match(exec, /runGitlabScan\(projectPath, ref, tier, startTime, enforceBudget\)/);
    assert.strictEqual((exec.match(/^\s+enforceBudget,$/gm) || []).length, 2, 'gitlab and github engine calls');
    const dispatch = read('website/app/lib/scan-engine-dispatch.ts');
    assert.match(dispatch, /runFullEngine\(\{[\s\S]*?deadlineMs,\s+enforceBudget,/);
  });

  it('scan-executor carries the engine verdict (engineMeta) into the ScanResult, on both the github and gitlab paths', () => {
    // Until GT-3.12 runScan destructured the dispatch result WITHOUT engineMeta,
    // so no stored result or host callback could ever see gateStatus / deferred.
    const exec = read('website/app/lib/scan-executor.ts');
    assert.strictEqual((exec.match(/rootCause, engineMeta \} = await runEngineForTier/g) || []).length, 2, 'both engine calls keep engineMeta');
    assert.strictEqual((exec.match(/^\s+engineMeta,$/gm) || []).length, 2, 'the github and gitlab returns both carry it');
    assert.match(exec, /engineMeta\?: Record<string, unknown>;/);
  });

  it('/api/scan/run enforces the budget AND renders the cut (a control pair: enforce <=> carry partial/checked/engineMeta)', () => {
    const run = read('website/app/api/scan/run/route.ts');
    assert.match(run, /deadlineMs: deadline,\s+\/\/[^\n]*\n(\s+\/\/[^\n]*\n)*\s+enforceBudget: true,/, 'the paid route sets the flag');
    assert.match(run, /engineMeta: budgetMetaOf\(result\),\s+partial: partialSummaryOf\(result\),\s+checked: checkedOf\(result\),/, 'and returns what the flag can cut');
    assert.match(run, /gateStatus: telemetryGateStatus\(result\)/, 'the flywheel records the engine verdict, not the issue count');
    assert.doesNotMatch(run, /result\.totalIssues === 0 && !result\.error \? "PASSED" : "BLOCKED"/);
  });

  it('GET /api/v1/scans/:id renders the cut the api-host job can now produce', () => {
    const route = read('website/app/api/v1/scans/[id]/route.ts');
    assert.match(route, /response\.checked = checkedOf\(result\);/);
    assert.match(route, /response\.partial = partialSummaryOf\(result\);/);
  });

  it('CONTROL: the surfaces that still drop the not-checked state do NOT enforce the budget (GT-3.12 part 2)', () => {
    for (const rel of ['website/app/api/scan/preview/route.ts', 'website/app/api/playground/scan/stream/route.ts', 'website/app/api/v1/scan/route.ts', 'website/app/api/playground/scan/route.ts']) {
      assert.doesNotMatch(read(rel), /enforceBudget/, `${rel} must not enforce the budget until it renders engineMeta.gateStatus / deferred`);
    }
    // runScanDirect (Zoobicon API) never sets it either.
    const exec = read('website/app/lib/scan-executor.ts');
    const direct = exec.slice(exec.indexOf('export async function runScanDirect'), exec.indexOf('const GITLAB_URL_RE'));
    assert.doesNotMatch(direct, /enforceBudget/);
  });

  it('the worker defaults to the deterministic tier (full engine, no AI spend), escalating to full only with allowance', () => {
    const worker = read('website/app/lib/scan-worker.js');
    assert.match(worker, /tier = 'deterministic',/);
    assert.match(worker, /allowance\.allowed \? 'full' : tier/);
    assert.doesNotMatch(worker, /scanTier = 'quick'/, 'quick is the free funnel sample, never the every-push tier');
  });

  it('TIERS declares the deterministic tier so KNOWN_TIERS accepts it', () => {
    const types = read('website/app/lib/scan-modules/types.ts');
    assert.match(types, /^\s*deterministic: QUICK_SHADOW_MODULES,/m);
  });

  it('cli-engine-runner accepts extra skipModules but always keeps the hosted-unsafe set skipped', () => {
    const runner = read('website/app/lib/cli-engine-runner.js');
    assert.match(runner, /skipModules = \[\]/);
    assert.match(runner, /new Set\(\[\.\.\.HOSTED_UNSAFE_MODULES, \.\.\./);
  });
});
