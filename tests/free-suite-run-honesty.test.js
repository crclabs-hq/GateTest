'use strict';

/**
 * The free suite says what actually ran, and who judged it.
 *
 * Onboarding PR 12 review (2026-10-16), measured in a real browser on the
 * PR head against expressjs/express with the engine unresolvable:
 *   1. /playground announced "free suite (0 of 122 modules)", streamed
 *      `module:locked` for syntax / lint / secrets / codeQuality — which then
 *      RAN on the runTier fallback — and said "ran 0 of 122 modules" beside
 *      four module cards and a 4/122 bar. The counts came from
 *      `hostedModulesForTier("quick")` computed when the route loaded (`[]`
 *      with no engine), not from the run.
 *   2. The fallback's verdict (Grade D, from a config-only .npmrc the engine
 *      judges clean by content) was shown as if the engine produced it; the
 *      payload's `engine: "runTier"` was never rendered (Doctrine #6).
 *   3. /playground's page kept a typed `QUICK_MODULES` list of four, so its
 *      copy said "4 modules" / "the four checks" while the engine runs three.
 *   4. The public stream route ran the engine on every request with no
 *      rate limit; only the preview had one, as a private Map.
 *
 * Every case drives the REAL route handler (tests/helpers/route-harness.js);
 * only the network edge and the engine dispatcher are doubled.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { loadRoute, loadStreamPost, readSse, ROOT } = require('./helpers/route-harness');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const FALLBACK_MODULES = ['syntax', 'lint', 'secrets', 'codeQuality'];

/** The runTier fallback as the dispatcher returns it when the engine cannot load. */
function fallbackRun() {
  const modules = FALLBACK_MODULES.map((name) => ({
    name,
    status: name === 'secrets' ? 'failed' : 'passed',
    checks: 5,
    issues: name === 'secrets' ? 1 : 0,
    duration: 3,
    details: name === 'secrets' ? ['.npmrc: committed sensitive file (.npmrc)'] : [],
  }));
  return { modules, totalIssues: 1, engineUsed: 'runTier' };
}

/** The engine's run: lint is held back by the host and says so. */
function engineRun() {
  const modules = [
    { name: 'syntax', status: 'passed', checks: 4, issues: 0, duration: 5, details: [], bands: { blocking: 0, held: 0, warning: 0, info: 0 } },
    { name: 'lint', status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: 'loads customer config — not run on the host' },
    { name: 'secrets', status: 'passed', checks: 6, issues: 0, duration: 5, details: [], bands: { blocking: 0, held: 0, warning: 0, info: 0 } },
    { name: 'codeQuality', status: 'passed', checks: 9, issues: 0, duration: 5, details: [], bands: { blocking: 0, held: 0, warning: 0, info: 0 } },
  ];
  return { modules, totalIssues: 0, engineUsed: 'cli', findings: [], findingSummary: null };
}

function gitHostDouble() {
  return {
    resolveRepoAuth: async () => ({ token: '' }),
    loadRepoFiles: async () => ({
      paths: ['index.js', '.npmrc'],
      fileContents: [{ path: 'index.js', content: 'module.exports = 1;\n' }, { path: '.npmrc', content: 'save-exact=true\n' }],
      source: 'anonymous-archive',
      truncated: false,
    }),
    resolveBaseBranchSha: async () => ({ sha: 'b'.repeat(40), defaultBranch: 'master', source: 'github' }),
  };
}

function streamWith(run, { hosted = null, onRun } = {}) {
  return loadStreamPost({
    '@/app/lib/scan-engine-dispatch': {
      // The engine is not on disk: the load-time list the old route trusted.
      hostedModulesForTier: () => hosted,
      runEngineForTier: async ({ onModuleEnd }) => {
        if (onRun) onRun();
        const r = run();
        for (const m of r.modules) onModuleEnd(m);
        return r;
      },
    },
    '@/app/lib/gluecron-client': gitHostDouble(),
    '@/app/lib/free-scan-viewer': { resolveFreeScanViewer: async () => ({ signedIn: false, canSignIn: false, login: null, canFix: false }) },
    '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_customer' },
  });
}

function request(ip, url = 'https://github.com/expressjs/express') {
  return {
    headers: { get: (h) => (h === 'x-forwarded-for' ? ip : null) },
    json: async () => ({ repo_url: url }),
    cookies: { get: () => undefined },
  };
}

async function scan(post, ip) {
  const res = await post(request(ip));
  if (res.status !== 200) return { status: res.status, events: [] };
  return { status: res.status, events: await readSse(res) };
}

describe('/playground on the runTier fallback: counts from the run, verdict not the engine\'s', () => {
  it('announces, locks and counts the modules that RAN, not a load-time list', async () => {
    const { events } = await scan(streamWith(fallbackRun), '203.0.113.1');
    const complete = events.find((e) => e.event === 'complete');
    assert.ok(complete, `the stream completed: ${JSON.stringify(events.filter((e) => e.event === 'error'))}`);
    const total = complete.data.totalModules;

    assert.equal(complete.data.freeModules, FALLBACK_MODULES.length, 'freeModules is the number of modules that ran');
    assert.match(complete.data.upgradeNote, new RegExp(`ran ${FALLBACK_MODULES.length} of ${total} modules\\. ${total - FALLBACK_MODULES.length} were not run`));

    const locked = events.filter((e) => e.event === 'module:locked').map((e) => e.data.name);
    for (const ran of FALLBACK_MODULES) {
      assert.ok(!locked.includes(ran), `${ran} ran, so it is never streamed as locked`);
    }
    assert.ok(locked.length > 0, 'control: the rest of the catalogue is still streamed as locked');

    const start = events.find((e) => e.event === 'start');
    assert.ok(start, 'a start event is sent');
    assert.notEqual(start.data.freeModules, 0, 'start never announces "0 of N" for a run that is about to run modules');
  });

  it('the fallback verdict is a cannot-tell state, never the engine\'s grade', async () => {
    const { events } = await scan(streamWith(fallbackRun), '203.0.113.2');
    const complete = events.find((e) => e.event === 'complete').data;
    assert.equal(complete.engine, 'runTier', 'the payload names the scanner that ran');
    assert.equal(complete.grade, '—', 'no letter grade from the fallback');
    assert.equal(complete.healthScore, null, 'no score from the fallback');
    assert.match(complete.gradeSummary, /Cannot tell — not the engine/);
    assert.ok(complete.engineNote && /engine could not run/.test(complete.engineNote), 'the reason travels with the result');
    assert.ok(complete.topFindings.length > 0, 'the findings are still listed — they are the fallback\'s, labelled');
  });

  it('control: on the engine, the grade stands, lint (held back) is not counted as run, and no engine note is sent', async () => {
    const { events } = await scan(streamWith(engineRun, { hosted: ['syntax', 'secrets', 'codeQuality'] }), '203.0.113.3');
    const complete = events.find((e) => e.event === 'complete').data;
    assert.equal(complete.engine, 'cli');
    assert.equal(complete.grade, 'A');
    assert.equal(complete.freeModules, 3, 'syntax, secrets, codeQuality ran; lint was held back');
    assert.equal(complete.engineNote, null);
    const locked = events.filter((e) => e.event === 'module:locked').map((e) => e.data.name);
    assert.ok(locked.includes('lint'), 'lint did not run, so it is listed as not run');
  });
});

describe('the free-suite routes are rate limited by one shared definition', () => {
  it('/playground stream: a second request from the same IP inside the window is refused before any engine work', async () => {
    let runs = 0;
    const post = streamWith(engineRun, { hosted: ['syntax', 'secrets', 'codeQuality'], onRun: () => { runs += 1; } });
    const first = await scan(post, '198.51.100.20');
    assert.equal(first.status, 200);
    const second = await post(request('198.51.100.20'));
    assert.equal(second.status, 429, 'the second request inside the window is refused');
    const body = await second.json();
    assert.match(String(body.error), /wait/i, 'the refusal says what to do');
    assert.equal(runs, 1, 'the refused request never reached the engine');
    // Control: a different visitor is not throttled by the first.
    const other = await scan(post, '198.51.100.21');
    assert.equal(other.status, 200, 'another IP is unaffected');
  });

  it('every free-suite route takes its guard from the one definition; no route keeps a private throttle', () => {
    for (const rel of [
      'website/app/api/playground/scan/stream/route.ts',
      'website/app/api/playground/scan/route.ts',
      'website/app/api/scan/preview/route.ts',
    ]) {
      const src = read(rel);
      assert.match(src, /createFreeSuiteGuard\(\)/, `${rel} builds its guard from app/lib/free-suite-limit`);
      assert.doesNotMatch(src, /new Map<string, number>\(\)|function tooSoon/, `${rel} keeps no private throttle`);
    }
    assert.match(read('website/app/lib/free-suite-limit.ts'), /PRESETS\.freeSuite/, 'the window is the shared limiter\'s preset');
  });

  it('the preview still refuses a second request from the same IP (shared guard, same behaviour)', async () => {
    const preview = loadRoute('website/app/api/scan/preview/route.ts', { '@/app/lib/gluecron-client': gitHostDouble() });
    const req = () => ({
      headers: { get: (h) => (h === 'x-forwarded-for' ? '198.51.100.30' : null) },
      json: async () => ({ repoUrl: 'not-a-repo-url' }),
    });
    const first = await preview.POST(req());
    assert.equal(first.status, 400, 'first request is let through to validation');
    const second = await preview.POST(req());
    assert.equal(second.status, 429, 'second request inside the window is refused');
  });
});

describe('/playground copy: the free suite has one definition, generated from the engine', () => {
  const page = read('website/app/playground/page.tsx');

  it('the page keeps no typed list of the free suite\'s modules', () => {
    assert.doesNotMatch(page, /const QUICK_MODULES\s*=/, 'no private QUICK_MODULES list');
    assert.doesNotMatch(page, /\[\s*"syntax"\s*,\s*"lint"\s*,\s*"secrets"\s*,\s*"codeQuality"\s*\]/, 'no typed module array');
  });

  it('no sentence types the free suite\'s size', () => {
    for (const phrase of [/\bWatch 4\b/, /\b4 modules\b/i, /\bfour checks\b/i, /\bsame four\b/i]) {
      assert.doesNotMatch(page, phrase, `page.tsx still types the count: ${phrase}`);
    }
  });

  it('the list comes from the engine via the server layout, and the page reads it', () => {
    const layout = read('website/app/playground/layout.tsx');
    assert.match(layout, /hostedModulesForTier\(/, 'the layout asks the engine (server side)');
    assert.match(layout, /FreeSuiteModulesProvider/, 'and hands the list to the page');
    assert.match(page, /useFreeSuiteModules\(\)/, 'the page reads that list, not its own');
  });

  it('the page renders the engine field: a run the engine did not judge shows a cannot-tell panel', () => {
    assert.match(page, /result\.engine/, 'page.tsx reads `engine` from the result');
    assert.match(page, /data-engine-verdict/, 'and renders a verdict panel for it');
  });
});
