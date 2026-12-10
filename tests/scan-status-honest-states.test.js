'use strict';

/**
 * The scan result pages say only what the server reported (2026-11-21 walkthrough, D02 D04 D17 D32 and the
 * doctrine-6 states). Each rule has its control: the shape that must be refused beside the one that must stand.
 *
 *  - GET /api/scan/status: a missing id is 400, an unknown id is 404, an unfinished scan is queued or running with
 *    the age it has waited and NO module rows; a finished scan returns its stored rows (the reload keeps its findings).
 *  - The page: a link that names a session is looked up first (no POST), polled while queued, started only when no
 *    scan has begun; it has no timer-driven progress and no module list before the engine reports one.
 *  - Class strings never join two utilities without a space (`bg-[var(--x)]text-sm` dropped the background).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { loadTsRoute, ROOT, WEB } = require('./helpers/load-ts-route');
const { loadRoute } = require('./helpers/route-harness');
const { loadComponent, render, React } = require('./helpers/render-tsx');
const { loadRecordingClient, setHostEnv, fastClient } = require('./helpers/recording-host-client');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const state = loadTsRoute('app/scan/status/scan-state.ts');
const timeout = loadTsRoute('app/scan/status/fetch-timeout.ts');
const panels = loadComponent('app/scan/status/ScanStatusPanels.tsx');
const resultPanels = loadComponent('app/scan/status/ScanResultPanels.tsx');
const FindingsPanel = loadComponent('app/components/FindingsPanel.tsx').default;

// ---------------------------------------------------------------------------------------------
describe('scan-state: what the page may say', () => {
  it('phaseOf accepts only the states the API reports', () => {
    for (const p of ['complete', 'failed', 'expired', 'queued', 'running', 'not_started', 'awaiting_payment']) assert.equal(state.phaseOf(p), p);
    // CONTROL: the old invented states are not states.
    for (const p of ['pending', 'scanning', '', undefined, 42]) assert.equal(state.phaseOf(p), null);
  });

  it('queued becomes delayed at the threshold, running and young queued never do', () => {
    assert.equal(state.isDelayed('queued', state.DELAYED_AFTER_SECONDS), true);
    assert.equal(state.isDelayed('queued', state.DELAYED_AFTER_SECONDS - 1), false);
    assert.equal(state.isDelayed('running', 9999), false);
    assert.equal(state.isDelayed('queued', null), false, 'an unknown age is never called delayed');
  });

  it('durations are read as seconds and minutes, never raw milliseconds', () => {
    assert.equal(state.formatDuration(850), '850ms');
    assert.equal(state.formatDuration(12_340), '12.3s');
    assert.equal(state.formatDuration(125_000), '2m 05s');
    assert.equal(state.formatDuration(undefined), 'unknown');
    assert.equal(state.formatDuration(-1), 'unknown');
  });

  it('the fix line states the fixable count and what is left, never "fix all N" when some are not fixable', () => {
    assert.equal(state.fixScopeSentence(5, 5), 'Fix 5 issues automatically');
    assert.equal(state.fixScopeSentence(1, 1), 'Fix 1 issue automatically');
    assert.equal(state.fixScopeSentence(5, 2), 'Fix 2 of 5 issues automatically (3 need manual review)');
    assert.match(state.fixScopeSentence(4, 0), /None of these findings can be fixed automatically/);
  });

  it('the lookup HTTP answer says no scan (400/404) or a broken lookup (anything else)', () => {
    assert.equal(state.lookupFailureKind(400), 'no_scan');
    assert.equal(state.lookupFailureKind(404), 'no_scan');
    assert.equal(state.lookupFailureKind(503), 'lookup_failed');
    assert.equal(state.lookupFailureKind(500), 'lookup_failed');
  });

  it('"payment is safe" needs a paid session: a checkout session id is paid, a bare or empty id is not', () => {
    assert.equal(state.hasPaidSession('cs_test_abc'), true);
    assert.equal(state.hasPaidSession(''), false);
    assert.equal(state.hasPaidSession('8f3a-queue-id'), false);
  });

  it('fix-flow copy follows the host: github.com is GitHub, merjax.com is not', () => {
    assert.equal(state.isGithubRepo('https://github.com/acme/app'), true);
    assert.equal(state.isGithubRepo('https://merjax.com/acme/app'), false);
    assert.equal(state.isGithubRepo('not a url'), false);
  });

  it('a modules that did not run are listed by name (never counted as passes)', () => {
    assert.deepEqual(state.skippedModuleNames([{ name: 'a', status: 'passed' }, { name: 'b', status: 'skipped' }, { name: 'c', status: 'failed' }]), ['b']);
    assert.deepEqual(state.skippedModuleNames([{ name: 'a', status: 'passed' }]), []);
  });

  it('D02: a stored finished scan keeps every module row and finding count after a reload', () => {
    const stored = {
      status: 'complete', totalModules: 2, completedModules: 2, totalIssues: 3, duration: 4200, repoUrl: 'https://github.com/acme/app', tier: 'full',
      modules: [{ name: 'secrets', status: 'failed', issues: 3, details: ['src/a.js:1 key', 'src/b.js:2 key', 'src/c.js:3 key'] }, { name: 'lint', status: 'passed', issues: 0 }],
    };
    const r = state.toScanResult(stored, 'complete');
    assert.equal(r.modules.length, 2);
    assert.equal(r.totalIssues, 3);
    assert.deepEqual(r.modules[0].details, stored.modules[0].details);
    assert.equal(r.repoUrl, 'https://github.com/acme/app');
    // CONTROL: the replay /api/scan/run returns for a finished purchase has no rows; read as a result it would be the bug.
    const replay = state.toScanResult({ status: 'complete', modules: [], totalIssues: 3, cached: true }, 'complete');
    assert.equal(replay.modules.length, 0, 'this is the shape the page must never settle on after a reload');
  });
});

// ---------------------------------------------------------------------------------------------
describe('fetch-timeout: a hung request ends with a visible, real message', () => {
  it('a server that never answers is aborted with a TimeoutError', async () => {
    const server = http.createServer(() => { /* never answers */ });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: timeout.timeoutSignal(80) }), (err) => timeout.isTimeout(err));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('CONTROL: a server that answers in time is not aborted', async () => {
    const server = http.createServer((_q, res) => res.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: timeout.timeoutSignal(30000) });
      assert.equal(await res.text(), 'ok');
    } finally {
      server.close();
    }
  });

  it('the message names what failed and why, with no raw parser text', () => {
    const t = new Error('x'); t.name = 'TimeoutError';
    assert.match(timeout.requestErrorMessage(t, 'The status lookup'), /status lookup did not finish: the server did not answer in time/i);
    // A non-timeout failure is the page's authored sentence: the browser's own text is never printed.
    const other = timeout.requestErrorMessage(new Error('socket hang up'), 'The scan');
    assert.equal(other, 'The scan did not finish. Check your connection and try again.');
    assert.doesNotMatch(other, /socket hang up/);
    for (const raw of ['Failed to fetch', 'Unexpected token < in JSON at position 0', 'connect ECONNREFUSED 10.0.0.1:3000']) {
      assert.doesNotMatch(timeout.requestErrorMessage(new Error(raw), 'The scan'), new RegExp(raw.split(' ')[0] + '\\s+\\S'), `${raw} is not printed`);
      assert.equal(timeout.requestErrorMessage(new Error(raw), 'The scan'), other);
    }
    assert.equal(timeout.requestErrorMessage('boom', 'The scan'), other, 'a non-Error throw is the same sentence');
    assert.equal(timeout.isTimeout(new Error('boom')), false);
  });

  it('every long-running fetch on the scan pages carries a timeout signal', () => {
    for (const [file, calls] of [
      ['website/app/scan/status/page.tsx', ['/api/scan/status?id=', '/api/scan/fix', '/api/checkout']],
      ['website/app/components/LiveScanTerminal.tsx', ['/api/scan/run']],
      ['website/app/scan/url/page.tsx', ['/api/scan/url']],
      ['website/app/scan/preview/page.tsx', ['/api/scan/preview']],
    ]) {
      const src = read(file);
      for (const url of calls) {
        const at = src.indexOf(`fetch(${url.endsWith('=') ? '`' : '"'}${url}`);
        assert.ok(at >= 0, `${file} calls ${url}`);
        assert.match(src.slice(at, at + 700), /signal: timeoutSignal\(TIMEOUT_MS\.\w+\)/, `${file}: ${url} has no timeout`);
      }
    }
  });

  it('the status id is URL-encoded in the lookup', () => {
    assert.match(read('website/app/scan/status/page.tsx'), /api\/scan\/status\?id=\$\{encodeURIComponent\(params\.id\)\}/);
  });
});

// ---------------------------------------------------------------------------------------------
function statusRoute({ rows = [], dbThrows = false, stripeKey = '', stripe = {} } = {}) {
  const prior = process.env.STRIPE_SECRET_KEY;
  process.env.STRIPE_SECRET_KEY = stripeKey;
  try {
    const mod = loadTsRoute('app/api/scan/status/route.ts', {
      'next/server': { NextResponse: { json: (body, init) => ({ body, status: (init && init.status) || 200 }) }, NextRequest: class {} },
      '../../../lib/db': { getDb: () => { if (dbThrows) throw new Error('db down'); return async () => rows; } },
      '@/app/lib/ci-fix-notice': { loadCiFixNotice: async () => null },
      https: {
        request(opts, cb) {
          const req = { on() { return req; }, setTimeout() {}, destroy() {}, end() { const res = new EventEmitter(); cb(res); res.emit('data', Buffer.from(JSON.stringify(stripe[opts.path] || {}))); res.emit('end'); } };
          return req;
        },
      },
    });
    return (id) => mod.GET({ nextUrl: { searchParams: { get: (k) => (k === 'id' ? id : null) } } });
  } finally {
    if (prior === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = prior;
  }
}

describe('GET /api/scan/status: the scan\'s real state', () => {
  it('D32: no id is HTTP 400 with a JSON message; an id that names no scan is HTTP 404', async () => {
    const none = await statusRoute()(null);
    assert.equal(none.status, 400);
    assert.equal(none.body.code, 'MISSING_ID');
    assert.match(none.body.error, /scan id is required/i);
    const unknown = await statusRoute({ stripeKey: 'sk_test_x', stripe: { '/v1/checkout/sessions/cs_nope': { error: { message: 'No such session' } } } })('cs_nope');
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.code, 'UNKNOWN_SCAN');
    // CONTROL: a real, finished scan is 200 (the refusal above is not a blanket error).
    const done = await statusRoute({ rows: [{ id: 'a', repo_url: 'https://github.com/a/b', tier: 'quick', status: 'completed', score: 90, summary: '', duration_ms: 10, results: [{ name: 'syntax', status: 'passed', issues: 0 }] }] })('cs_ok');
    assert.equal(done.status, 200);
  });

  it('a lookup that itself broke is HTTP 503, never "pending" or "unknown scan"', async () => {
    const r = await statusRoute({ dbThrows: true })('cs_x');
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'STATUS_LOOKUP_FAILED');
  });

  it('D04: a pending scan row is queued with its age and no module rows or percentage', async () => {
    const created = new Date(Date.now() - 200_000).toISOString();
    const r = await statusRoute({ rows: [{ id: 'a', repo_url: 'https://github.com/a/b', tier: 'full', status: 'pending', created_at: created }] })('cs_q');
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'queued');
    assert.ok(r.body.ageSeconds >= 199 && r.body.ageSeconds < 260, `age ${r.body.ageSeconds}`);
    assert.deepEqual(r.body.modules, [], 'no invented module rows');
    assert.equal(r.body.progress, 0, 'no invented percentage');
    assert.equal(r.body.estimated, undefined);
    // CONTROL: a running row says running.
    const run = await statusRoute({ rows: [{ id: 'a', repo_url: 'x', tier: 'full', status: 'running', created_at: created }] })('cs_r');
    assert.equal(run.body.status, 'running');
  });

  it('D02: a finished scan returns its stored module rows and findings', async () => {
    const results = [{ name: 'secrets', status: 'failed', checks: 4, issues: 2, duration: 30, details: ['a.js:1 key', 'b.js:2 key'] }, { name: 'lint', status: 'passed', checks: 9, issues: 0, duration: 10 }];
    const r = await statusRoute({ rows: [{ id: 'a', repo_url: 'https://github.com/a/b', tier: 'full', status: 'completed', score: 80, summary: '', duration_ms: 99, results }] })('cs_done');
    assert.equal(r.body.status, 'complete');
    assert.equal(r.body.modules.length, 2);
    assert.equal(r.body.totalIssues, 2);
    assert.deepEqual(r.body.modules[0].details, ['a.js:1 key', 'b.js:2 key']);
  });

  it('a paid session with no stored scan is not_started; an unpaid one is awaiting_payment', async () => {
    const pending = await statusRoute({ stripeKey: 'sk_test_x', stripe: { '/v1/checkout/sessions/cs_p': { metadata: { tier: 'full', repo_url: 'https://github.com/a/b' }, payment_intent: 'pi_1' }, '/v1/payment_intents/pi_1': { status: 'succeeded', metadata: {} } } })('cs_p');
    assert.equal(pending.body.status, 'not_started');
    assert.equal(pending.body.repoUrl, 'https://github.com/a/b');
    const unpaid = await statusRoute({ stripeKey: 'sk_test_x', stripe: { '/v1/checkout/sessions/cs_u': { metadata: { tier: 'full' } } } })('cs_u');
    assert.equal(unpaid.body.status, 'awaiting_payment');
  });
});

// ---------------------------------------------------------------------------------------------
describe('the status page tells no invented story', () => {
  const page = read('website/app/scan/status/page.tsx');
  const panels = read('website/app/scan/status/ScanStatusPanels.tsx');
  const terminal = read('website/app/components/LiveScanTerminal.tsx');
  const outcomes = read('website/app/scan/status/ScanStatusOutcomes.tsx');
  const all = page + panels + outcomes; // the page and the panels it renders (the header and rows live in the panels, the end states and fix result in the outcomes)

  it('D02: the page itself never POSTs a run; a session link is looked up first and a reload starts nothing', () => {
    assert.doesNotMatch(page, /fetch\("\/api\/scan\/run"/, 'the only run POST is the terminal\'s, mounted only for not_started or a re-run');
    assert.match(page, /startRun && !scanResult && params\.repo/);
    const link = loadTsRoute('app/scan/status/scan-link.ts');
    assert.equal(link.decideScanLink({ id: 'cs_test_1', repo: 'https://github.com/a/b', tier: 'full' }, true), 'lookup');
    assert.equal(link.decideScanLink({ id: '', repo: 'https://github.com/a/b', tier: 'quick' }, true), 'start');
    assert.match(page, /toScanResult<ModuleResult>\(data as Record<string, unknown>, phase\)/, 'the stored rows are what a finished scan shows');
  });

  it('D02: a revisit never auto-starts a fix; only a run this page made may', () => {
    assert.match(page, /if \(fixTriggered\.current \|\| !ranHere\.current\) return;/);
    assert.match(page, /ranHere\.current = true; onRunComplete\(raw\)/);
  });

  it('D02: the run route\'s cached replay (no rows) is read back from the stored scan, not shown as a result', () => {
    assert.match(page, /data\.cached === true && \(!data\.modules \|\| data\.modules\.length === 0\) && params\.id/);
  });

  it('D04: no timer ticks modules green, no percentage is computed from time', () => {
    assert.doesNotMatch(page, /animIndex|animModules|setAnimModules|REGISTRY_MODULES/);
    assert.doesNotMatch(page, /Math\.min\([^)]*95\)/);
    assert.doesNotMatch(page, /displayProgress/);
    assert.doesNotMatch(terminal, /Math\.min\([^)]*95\)/);
  });

  it('D04: a run this page starts shows the same honest wait as a server-reported one: pending rows, no percentage, no bar, no timer', () => {
    assert.match(page, /\{busy && \(\s*<>\s*<WaitPanel[\s\S]{0,200}<PendingModules loading=\{loading\}/, 'one wait state for both kinds of run');
    const result = read('website/app/scan/status/ScanResultPanels.tsx');
    assert.doesNotMatch(result, /setInterval|setTimeout|useEffect|useState|ProgressBar|rp-progress|rp-fill|displayProgress/, 'nothing moves and nothing is computed');
    const html = text(React.createElement(resultPanels.PendingModules, { loading: false, scanResult: null, isComplete: false, isFailed: false, tier: 'quick' }));
    assert.equal(text(React.createElement(resultPanels.PendingModules, { loading: false, scanResult: null, isComplete: false, isFailed: true, tier: 'quick' })).trim(), '', 'CONTROL: a failed run shows no pending list');
    assert.match(html, /Syntax[\s\S]*result pending/);
    assert.doesNotMatch(html, /passed|%/, 'a pending row is never a pass and carries no figure');
  });

  it('D04: while waiting, the panel shows no module rows and no percentage, only what the server said', () => {
    const wait = panels.slice(panels.indexOf('export function WaitPanel'), panels.indexOf('function repoName'));
    assert.doesNotMatch(wait, /%|ModuleRows|\.map\(/);
    assert.match(wait, /no per-module progress to show/);
  });

  it('D04: the preview page lists no modules as done and walks nothing on a timer', () => {
    const preview = read('website/app/scan/preview/page.tsx');
    assert.doesNotMatch(preview, /doneModules|activeModule|setInterval/);
    assert.doesNotMatch(preview, /PLACEHOLDER_QUICK_MODULES/);
  });

  it('doctrine 6: queued and delayed are states, and partial / not-checked modules are named', () => {
    assert.match(panels, /Still waiting for a worker/);
    assert.match(panels, /Taking longer than usual/);
    assert.match(panels, /data-phase=\{delayed \? "delayed" : phase\}/);
    assert.match(all, /data-skipped-modules/);
    assert.match(panels, /word: "not checked"/);
    assert.doesNotMatch(panels, /SKIPPED/);
  });

  it('D17: a failed scan is not drawn green: the bar is gone and the failure panel is state-coloured', () => {
    assert.doesNotMatch(all, /#059669/);
    assert.doesNotMatch(all, /bg-amber-50|bg-green-50|text-amber-|text-green-/);
    assert.match(panels, /if \(f\.isFailed\) return "failed"/, 'a failed scan is the failed verdict, never the passed one');
    assert.match(outcomes, /data-state="failed" role="alert"[\s\S]{0,200}<StateGlyph state="failed"/, 'the failure panel is drawn by the failed mark, not a pass colour');
    assert.doesNotMatch(all, /(?:bg|border|text)-(?:danger|warning)/, 'the onboarding copy guard: severity is shape, not a colour utility');
  });

  it('D13: "payment is safe" appears only for a paid session', () => {
    assert.match(all, /hasPaidSession\(params\.id\)\s*\?\s*"Your payment is safe/);
    assert.match(all, /: "Nothing was charged for this scan\./);
  });

  it('D09: fix-flow copy does not claim a token the sign-in never asks for', () => {
    const fixAuth = read('website/app/scan/status/FixAuthPanel.tsx');
    assert.doesNotMatch(fixAuth + page, /OAuth token|No PAT needed|token scoped to your repos/);
    assert.match(fixAuth, /does not give GateTest write access/);
    assert.match(fixAuth, /GateTest GitHub App/);
    // CONTROL: the code behind the copy: sign-in asks for profile and e-mail only.
    assert.match(read('website/app/api/auth/github/route.ts'), /scope: "read:user user:email"/);
  });

  it('D24: the fix line states the fixable count; durations are formatted', () => {
    assert.match(page, /fixScopeSentence\(totalIssues, fixableCount\)/);
    assert.doesNotMatch(page, /Fix all \{/);
    assert.doesNotMatch(page, /scanned in \{scanResult\?\.duration\}ms/);
  });

  it('D06: no dead /#pricing anchor on the scan pages: every start-a-scan link goes through NewScanLink', () => {
    for (const f of ['website/app/scan/status/page.tsx', 'website/app/scan/status/ScanStatusPanels.tsx', 'website/app/scan/url/page.tsx']) {
      assert.doesNotMatch(read(f), /href="\/#pricing"/, f);
    }
    // One definition (components/NewScanLink.tsx); the scan pages import it, none keeps a copy.
    assert.equal(fs.existsSync(path.join(ROOT, 'website/app/scan/status/NewScanLink.tsx')), false);
    for (const f of ['website/app/scan/status/page.tsx', 'website/app/scan/status/ScanStatusPanels.tsx', 'website/app/scan/url/page.tsx']) {
      assert.match(read(f), /import NewScanLink from "@\/app\/components\/NewScanLink";/, f);
    }
    assert.match(read('website/app/components/NewScanLink.tsx'), /gate\.state === "open" \? "\/#pricing" : "\/playground"/);
  });

  it('D11/D14: priced upsells sit behind the sales gate, prices and counts come from their homes, and no unmeasured label stays', () => {
    const cards = read('website/app/scan/status/UpgradeCards.tsx');
    const url = read('website/app/scan/url/page.tsx');
    for (const [name, src] of [['UpgradeCards', cards], ['status page', page], ['url page', url]]) {
      assert.doesNotMatch(src, /\$\d{2,3}\b/, `${name} types a price`);
      assert.doesNotMatch(src, /Most popular|Recommended for you/, `${name} keeps a label with no data behind it`);
    }
    assert.match(cards, /<SalesGate closed=\{null\}>/);
    assert.match(cards, /tierPrice\("scan_fix"\)/);
    assert.match(url, /<SalesGate closed=\{null\}>[\s\S]*?tierPrice\("scan_fix"\)/);
    assert.doesNotMatch(url, /GateTest can scan \{TOTAL_MODULES\} modules/);
    assert.doesNotMatch(page, /!salesPaused/, 'the old check showed the offer while the status was still loading');
    assert.match(page, /useSalesGate\(\)\.state === "open"/);
  });

  it('D24: "Excellent!" is gone from /scan/url', () => {
    assert.doesNotMatch(read('website/app/scan/url/page.tsx'), /Excellent!/);
  });

  it('D30: /scan/url has no label-only chips that look clickable', () => {
    const url = read('website/app/scan/url/page.tsx');
    assert.doesNotMatch(url, /Security headers" \}|label: "Page speed"/);
    assert.match(url, /Checks: security headers, page speed/);
  });

  it('the upgrade failure is visible, not silent', () => {
    assert.match(page, /setUpgradeError\(requestErrorMessage\(err, "Starting checkout"\)\)/);
  });

  it('/scan/preview copy says what the endpoint accepts: public GitHub repos; a Merjax repo is refused without sign-in', () => {
    const preview = read('website/app/scan/preview/page.tsx');
    assert.match(preview, /Public GitHub repos only\. A private repo, or one on Merjax/);
    // CONTROL: the code behind the copy.
    const poll = read('website/app/api/scan/request/[id]/route.ts');
    assert.match(poll, /merjaxGateRefusal\(\{ state: gate\[1\] \}, slug\[1\], slug\[2\]\)/);
  });

  it('the preview shows the real error text, not a raw parser message', () => {
    const preview = read('website/app/scan/preview/page.tsx');
    assert.match(preview, /res\.json\(\)\.catch\(\(\) => null\)/);
    assert.doesNotMatch(preview, /err instanceof Error \? err\.message/);
  });
});

// ---------------------------------------------------------------------------------------------
// A class string must never join two utilities without a space: `bg-[var(--surface-solid)]text-sm` is one
// unknown class, so the background silently disappears (five cards on the result page, 2026-11-21).
const JOINED = /\[(?:var\(|#|\d)[^\]\s"'`]*\](?:text-|bg-|border-|px-|py-|p-|m-|rounded|font-|hover:|focus:|disabled:|shadow|opacity-|ring-|flex|grid|gap-|w-|h-)/;

function sourceFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.(tsx|jsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('class strings: no two utilities joined without a space', () => {
  it('CONTROL: the detector fires on the real defect and stays quiet on the right shape', () => {
    assert.match('rounded-lg border border-border bg-[var(--surface-solid)]text-sm font-mono', JOINED);
    assert.match('bg-[var(--surface-solid)]hover:border-accent/40', JOINED);
    assert.doesNotMatch('rounded-lg border bg-[var(--surface-solid)] text-sm font-mono', JOINED);
    assert.doesNotMatch('grid-cols-[1fr_2fr] gap-4', JOINED);
  });

  it('no string literal anywhere in website/app joins utilities across an arbitrary-value bracket', () => {
    const bad = [];
    for (const file of sourceFiles(path.join(WEB, 'app'))) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, i) => {
        for (const m of line.matchAll(/"([^"\n]*)"|`([^`\n]*)`/g)) {
          const s = m[1] ?? m[2] ?? '';
          if (JOINED.test(s)) bad.push(`${path.relative(ROOT, file)}:${i + 1}: ${s.slice(0, 80)}`);
        }
      });
    }
    assert.deepEqual(bad, []);
  });
});

// ---------------------------------------------------------------------------------------------
// What /scan/preview really accepts: the parser reads github.com AND merjax.com / gluecron.com (repo-url.js:14-21). The route
// queues either (GT-F.116); the worker reads a Merjax repo only when the host itself calls it public (scan-executor.ts
// gatePublicMerjax) and otherwise records not_checked, which the poll route says as the sign-in notice (read-coverage.js).
// The page copy says exactly that.
describe('/scan/preview: the copy matches the route', () => {
  async function post(repoUrl) {
    const queued = [];
    const { POST } = loadRoute('website/app/api/scan/preview/route.ts', {
      '@/app/lib/scan-request-handlers': { handleScanRequestPost: async (a) => { queued.push(a.body.repoUrl); return { status: 202, body: { ok: true, state: 'queued', id: 'req:preview:x', pollUrl: '/p' }, headers: {} }; } },
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }), freeSuiteLimitWords: () => '', FREE_SUITE_RATE_LIMIT_MS: 0 },
      '@/app/lib/db': { getDb: () => () => null },
    });
    const res = await POST({ headers: { get: () => '198.51.100.8' }, json: async () => ({ repoUrl }) });
    return { status: res.status, queued };
  }

  async function workerRead(repoUrl, gate) {
    const restore = setHostEnv({ pat: false });
    try {
      const { client, log } = loadRecordingClient({ glcAnswer: () => 200 });
      const { loadTsTree } = require('./helpers/load-ts-tree');
      const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
        './db': { getDb: () => { throw new Error('no database'); } },
        // A Merjax repository is read only when the host itself calls it public (gatePublicMerjaxRepo); the host here says private.
        './gluecron-client': { ...fastClient(client), gatePublicMerjaxRepo: async () => gate },  // retired-ok: compatibility identifier
        './scan-engine-dispatch': { CLI_ENGINE_TIERS: new Set(['quick']), runEngineForTier: async () => ({ engineUsed: 'cli', modules: [], findings: [] }) },
      });
      const result = await runScan(repoUrl, 'quick', { freeSuite: true, credential: { token: '', source: 'anonymous' }, gatePublicMerjax: true });
      return { result, log };
    } finally { restore(); }
  }

  it('a Merjax repo the host does not call public is not checked (the sign-in notice) and nothing is read', async () => {
    for (const url of ['https://merjax.com/acme/public-repo', 'https://gluecron.com/acme/public-repo']) {  // retired-ok: compatibility identifier
      const q = await post(url);
      assert.deepEqual([q.status, q.queued], [202, [url]], 'the route queues it; the worker decides');
      const r = await workerRead(url, { state: 'private' });
      assert.equal(r.result.notChecked, true, url);
      assert.equal(r.result.notCheckedReason, 'git-host:merjax-private');
      assert.deepEqual([r.log.gluecron.length, r.log.github.length], [0, 0]);  // retired-ok: compatibility identifier
    }
    assert.match(require('../website/app/lib/read-coverage').merjaxGateRefusal({ state: 'private' }, 'acme', 'r').error, /needs sign-in to read/);
  });

  it('CONTROL: a public GitHub repo is queued', async () => {
    const q = await post('https://github.com/acme/app');
    assert.deepEqual([q.status, q.queued], [202, ['https://github.com/acme/app']]);
  });

  it('the page says public GitHub repos only, and where a Merjax or private repo goes', () => {
    assert.match(read('website/app/scan/preview/page.tsx'), /Public GitHub repos only\. A private repo, or one on Merjax/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('the same flow\'s shared components say the true thing', () => {
  it('FindingsPanel: "All clear" only when nothing was skipped; a partial scan names what was not checked', () => {
    const src = read('website/app/components/FindingsPanel.tsx');
    const empty = src.slice(src.indexOf('if (findings.length === 0) {'), src.indexOf('const filtering ='));
    assert.match(empty, /m\.status === "skipped" \|\| \(m as \{ crashed\?: unknown \}\)\.crashed/, 'rows the engine skipped or stamped crashed are not passes');
    assert.match(empty, /\.\.\.notChecked/, 'modules the page knows were cut are named too');
    assert.match(empty, /Not a pass\./);
    assert.match(empty, /state="notChecked"/);
    // CONTROL: the clean branch still exists for a scan that ran everything.
    assert.match(empty, /state="pass"[^]*All clear\./);
    assert.match(read('website/app/scan/status/page.tsx'), /notChecked=\{notRunAll\}/, 'the page passes every module that did not run');
  });

  it('ScanFeedback: no white fill under near-white text', () => {
    const src = read('website/app/components/ScanFeedback.tsx');
    assert.doesNotMatch(src, /\bbg-white\b/);
    assert.match(src, /bg-\[var\(--surface-solid\)\]/);
    // CONTROL: the old strings are what the detector looks for.
    assert.match('rounded-xl border border-border bg-white px-4 py-3', /\bbg-white\b/);
  });
});

describe('/scan/url: no dark text on a dark card', () => {
  it('severity words and notices use the foreground token, not -700/-800 tones that vanish on the navy ground (D03)', () => {
    const src = read('website/app/scan/url/page.tsx');
    assert.doesNotMatch(src, /text-(?:red|amber|emerald|sky|orange)-[78]00/);
    // CONTROL: the old strings are what the detector looks for.
    assert.match('text-red-800 leading-relaxed', /text-(?:red|amber|emerald|sky|orange)-[78]00/);
  });
});

// ---------------------------------------------------------------------------------------------
// ONE definition of "clean": scan-state isClean / notRunNames. Header, chip, summary card, closing card and the
// findings panel all read it, so a run that did not run everything never says "All Clear" anywhere.
const text = (el) => render(el).replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');
const MOD = (name, status = 'passed', extra = {}) => ({ name, status, checks: 1, issues: 0, duration: 1, ...extra });
const FULL = [MOD('a'), MOD('b'), MOD('c'), MOD('d')];

const CASES = {
  clean:          { modules: FULL, totalIssues: 0, checked: 'full', cut: null, clean: true, notRun: [] },
  zeroSkipped:    { modules: [MOD('a'), MOD('b'), MOD('c', 'skipped'), MOD('d', 'skipped')], totalIssues: 0, checked: 'full', cut: null, clean: false, notRun: ['c', 'd'] },
  zeroCut:        { modules: [MOD('a'), MOD('b'), MOD('c', 'skipped'), MOD('d', 'skipped')], totalIssues: 0, checked: 'partial', cut: { status: 'PARTIAL', sentence: '2 of 4 modules ran.' }, engineMeta: { deferred: [{ module: 'c' }, { module: 'd' }] }, clean: false, notRun: ['c', 'd'] },
  zeroNotChecked: { modules: FULL, totalIssues: 0, checked: 'not_checked', cut: { status: 'NOT_CHECKED', sentence: 'Nothing was checked.' }, clean: false, notRun: [] },
  zeroCrashed:    { modules: [MOD('a'), MOD('b', 'failed', { crashed: 'timed out' }), MOD('c'), MOD('d')], totalIssues: 0, checked: 'partial', cut: { status: 'PARTIAL', sentence: '1 of 4 modules did not complete.' }, partial: { crashed: ['b'] }, clean: false, notRun: ['b'] },
  crashedStored:  { modules: FULL, totalIssues: 0, checked: 'partial', cut: { status: 'PARTIAL', sentence: 'x' }, engineMeta: { crashed: { count: 1, total: 4, names: ['d'] } }, clean: false, notRun: ['d'] },
  findings:       { modules: [MOD('a', 'failed', { issues: 2, details: ['src/x.js:1 bad'] }), MOD('b')], totalIssues: 2, checked: 'full', cut: null, clean: false, notRun: [] },
  // a positive definition: each of these used to read "All Clear / passed all checks"
  emptyModules:   { modules: [], totalIssues: 0, checked: 'full', cut: null, clean: false, notRun: [] },
  errorStatus:    { modules: [MOD('a'), MOD('b', 'error')], totalIssues: 0, checked: 'full', cut: null, clean: false, notRun: ['b'] },
  timeoutStatus:  { modules: [MOD('a'), MOD('b', 'timeout')], totalIssues: 0, checked: 'full', cut: null, clean: false, notRun: ['b'] },
  pendingStatus:  { modules: [MOD('a'), MOD('b', 'pending')], totalIssues: 0, checked: 'full', cut: null, clean: false, notRun: ['b'] },
  runningStatus:  { modules: [MOD('a'), MOD('b', 'running')], totalIssues: 0, checked: 'full', cut: null, clean: false, notRun: ['b'] },
  unknownStatus:  { modules: [MOD('a'), MOD('b', 'weird')], totalIssues: 0, checked: 'full', cut: null, clean: false, notRun: ['b'] },
  noCount:        { modules: FULL, totalIssues: undefined, checked: 'full', cut: null, clean: false, notRun: [] },
  gateNotChecked: { modules: FULL, totalIssues: 0, checked: undefined, cut: null, gateStatus: 'NOT_CHECKED', clean: false, notRun: [] },
  gatePartial:    { modules: FULL, totalIssues: 0, checked: undefined, cut: null, gateStatus: 'PARTIAL', clean: false, notRun: [] },
  gateBlocked:    { modules: FULL, totalIssues: 0, checked: 'full', cut: null, gateStatus: 'BLOCKED', clean: false, notRun: [] },
  // CONTROLS: an old stored row with no `checked` field and every module passed reads clean; so does a PASSED verdict
  oldStoredClean: { modules: FULL, totalIssues: 0, checked: undefined, cut: null, clean: true, notRun: [] },
  gatePassed:     { modules: FULL, totalIssues: 0, checked: 'full', cut: null, gateStatus: 'PASSED', clean: true, notRun: [] },
};

describe('clean: one definition (truth table)', () => {
  for (const [name, c] of Object.entries(CASES)) {
    it(`${name}: notRunNames and isClean`, () => {
      const run = { modules: c.modules, engineMeta: c.engineMeta, partial: c.partial };
      assert.deepEqual(state.notRunNames(run).sort(), c.notRun, 'the modules that did not run');
      assert.equal(state.isClean({ totalIssues: c.totalIssues, modules: c.modules, notRun: state.notRunNames(run), cut: c.cut ? c.cut.status : null, checked: c.checked, gateStatus: c.gateStatus }), c.clean);
    });
  }

  it('the headline says All Clear only for clean, and names the not-a-pass state otherwise', () => {
    const h = (name) => state.headlineOf({ totalIssues: CASES[name].totalIssues, clean: CASES[name].clean, cut: CASES[name].cut });
    assert.equal(h('clean'), 'All Clear');
    assert.equal(h('zeroSkipped'), 'No Issues in What Ran');
    assert.equal(h('zeroCut'), 'Partial Scan');
    assert.equal(h('zeroNotChecked'), 'Not Checked');
    assert.equal(h('zeroCrashed'), 'Partial Scan');
    assert.equal(h('findings'), '2 Issues Found');
  });

  it('the not-a-pass sentence never prints a suite size', () => {
    assert.equal(state.notAPassSentence(4, 2), 'No issues in the 4 modules that ran; 2 did not run. Not a pass.');
    assert.doesNotMatch(state.notAPassSentence(1, 1), /-module/);
  });
});

describe('rendered text: "All Clear" / "Clean across" / "passed all checks" never appears when something did not run', () => {
  const PASS = /All Clear|All clear|Clean across|passed all checks|Passed the Quick Scan/;
  function surfaces(c) {
    const run = { modules: c.modules, engineMeta: c.engineMeta, partial: c.partial };
    const notRunAll = state.notRunNames(run);
    const clean = state.isClean({ totalIssues: c.totalIssues, modules: c.modules, notRun: notRunAll, cut: c.cut ? c.cut.status : null, checked: c.checked, gateStatus: c.gateStatus });
    const scanResult = { totalIssues: c.totalIssues, completedModules: c.modules.length - notRunAll.length, duration: 1000, modules: c.modules, checked: c.checked, partial: c.partial || null, engineMeta: c.engineMeta || null };
    const header = text(React.createElement(panels.ScanHeader, { cut: c.cut, isComplete: true, isExpired: false, isFailed: false, delayed: false, loading: false, lookupError: null, queued: false, repo: 'https://github.com/a/b', notRun: [], notRunAll, clean, scanResult }));
    const summary = text(React.createElement(resultPanels.ResultSummary, { scanResult, cut: c.cut, notRunAll, clean, totalIssues: c.totalIssues, fixTier: false, fixableCount: 0, fixResult: null, fixing: false, runFix() {} }));
    const findings = c.totalIssues === 0 && c.modules.length > 0 ? text(React.createElement(FindingsPanel, { modules: c.modules, notChecked: notRunAll, incomplete: c.totalIssues === 0 && !clean })) : '';
    return { header, summary, findings, all: `${header} | ${summary} | ${findings}` };
  }

  it('CONTROL: a clean run, an old stored row without a checked field and a PASSED verdict say All Clear on the header, the summary and the findings panel', () => {
    for (const name of ['clean', 'oldStoredClean', 'gatePassed']) {
    const s = surfaces(CASES[name]);
    assert.match(s.header, /All Clear/);
    assert.match(s.summary, /passed all checks/);
    assert.match(s.findings, /All clear/);
    }
  });

  for (const name of ['zeroSkipped', 'zeroCut', 'zeroNotChecked', 'zeroCrashed', 'crashedStored', 'emptyModules', 'errorStatus', 'timeoutStatus', 'pendingStatus', 'runningStatus', 'unknownStatus', 'noCount', 'gateNotChecked', 'gatePartial', 'gateBlocked']) {
    it(`${name}: no surface reads as a pass`, () => {
      const s = surfaces(CASES[name]);
      assert.doesNotMatch(s.all, PASS, s.all);
    });
  }

  it('zero issues with skipped modules says what did not run, on the summary and the findings panel', () => {
    const s = surfaces(CASES.zeroSkipped);
    assert.match(s.summary, /No issues in the 2 modules that ran; 2 did not run\. Not a pass\./);
    assert.match(s.findings, /Not a pass/);
    assert.match(s.findings, /Not checked: c, d/);
    assert.match(s.header, /Not fully checked/);
    assert.match(s.header, /No Issues in What Ran/);
  });

  it('a crashed module (a stamp on its stored row) is not run: the panel names it under the "Not checked" banner', () => {
    const s = surfaces(CASES.zeroCrashed);
    assert.match(s.findings, /Not checked: b/);
    assert.doesNotMatch(s.findings, /All clear/);
  });

  it('not checked with no module named still is not "All clear"', () => {
    const s = surfaces(CASES.zeroNotChecked);
    assert.match(s.findings, /The scan was not completed/);
  });

  it('the closing card on the page uses the same definition', () => {
    const page = read('website/app/scan/status/page.tsx');
    assert.match(page, /!clean\s*\?\s*notAPassLine\(\{/);
    assert.match(page, /\{clean && params\.tier === "quick" && \(/);
    assert.match(page, /const clean = isComplete && isClean\(/);
    assert.doesNotMatch(page, /skippedModuleNames|const skipped\b/, 'no second notion of skipped');
  });
});

describe('chip and headline say different things', () => {
  it('queued, scanning, failed and expired headlines add information the chip does not carry', () => {
    const base = { cut: null, isComplete: false, isExpired: false, isFailed: false, delayed: false, loading: false, lookupError: null, queued: false, repo: 'https://github.com/acme/app', notRun: [], notRunAll: [], clean: false, scanResult: null };
    const states = { queued: { queued: true }, scanning: {}, failed: { isFailed: true }, expired: { isExpired: true }, delayed: { queued: true, delayed: true } };
    for (const [name, over] of Object.entries(states)) {
      const html = render(React.createElement(panels.ScanHeader, { ...base, ...over }));
      const chip = ((html.match(/<div class="rp-crumb">(.*?)<\/div>/) || [])[1] || '').replace(/<[^>]+>/g, '').split(' / ').pop().trim();
      const h1 = (html.match(/<h1[^>]*>([^<]*)</) || [])[1].trim();
      assert.notEqual(chip.toLowerCase(), h1.toLowerCase(), `${name}: chip "${chip}" and headline "${h1}" repeat`);
    }
  });
});

describe('a crashed module row is drawn as not checked', () => {
  it('ModuleRows renders a row stamped crashed as NOT CHECKED with the reason, never as a failure with "0 issues"', () => {
    const html = text(React.createElement(panels.ModuleRows, { modules: [MOD('secrets', 'failed', { crashed: 'timed out', checks: 0, duration: 0 }), MOD('lint')] }));
    assert.match(html, /Secrets timed out before finishing not checked/);
    assert.doesNotMatch(html, /0 issue/);
    // CONTROL: a real failure with findings still shows its issues.
    assert.match(text(React.createElement(panels.ModuleRows, { modules: [MOD('lint', 'failed', { issues: 2, details: ['a.js:1 x'] })] })), /2 issues/);
  });
});

describe('a crashed module is NOT CHECKED with an authored class sentence, never its raw error', () => {
  const { customerCrash, customerReason } = require('../website/app/lib/not-checked-copy');
  const CLASSES = [
    ['Error: timed out after 30000ms', 'timed out before finishing'],
    ['module exceeded its time limit', 'timed out before finishing'],
    ['Error: boom: out of memory', 'ran out of memory'],
    ['FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory', 'ran out of memory'],
    ['Error: spawn ENOMEM', 'ran out of memory'],
    ['Error: Cannot read properties of undefined', 'stopped with an internal error'],
    ['TypeError: x is not a function at /opt/gatetest/src/modules/a.js:12:3', 'stopped with an internal error'],
    [true, 'stopped with an internal error'],
    ['', 'stopped with an internal error'],
    [undefined, 'stopped with an internal error'],
  ];
  const RAW = /boom|Cannot read|ENOMEM|\/opt\/|TypeError|heap|Allocation|30000ms|time limit/;
  const nameOf = (c) => `crash${CLASSES.findIndex((x) => x[0] === c)}`;

  it('each crash class maps to its sentence, and the sentence never carries the raw text', () => {
    for (const [raw, sentence] of CLASSES) {
      assert.equal(customerCrash(raw), sentence, String(raw));
      assert.doesNotMatch(customerCrash(raw), RAW);
    }
    assert.equal(customerCrash(new Error('out of memory')), 'ran out of memory', 'an Error is classified by its message');
  });

  it('the rendered row, the All checks table and the fix of a re-render all print the sentence and not the raw error', () => {
    for (const [raw, sentence] of CLASSES) {
      if (!raw) continue; // a falsy stamp is not a crash row (notRunNames reads `crashed` as truthy)
      const mod = MOD(nameOf(raw), 'failed', { crashed: raw, skipped: `did not complete: ${raw}`, checks: 0, duration: 0 });
      const html = text(React.createElement(panels.ModuleRows, { modules: [mod] }));
      assert.ok(html.includes(sentence + ' not checked'), `${String(raw)} -> ${html}`);
      assert.doesNotMatch(html, RAW, 'the raw error is not on the page');
      assert.equal(customerReason(sentence), sentence, 'a renderer that passes the sentence through customerReason keeps it');
    }
  });

  it('CONTROL: a module that ran and failed shows its finding line, and an engine skip keeps its authored reason', () => {
    assert.match(text(React.createElement(panels.ModuleRows, { modules: [MOD('lint', 'failed', { issues: 1, details: ['a.js:3 unused variable'] })] })), /1 issue/);
    assert.match(text(React.createElement(panels.ModuleRows, { modules: [MOD('lint', 'skipped', { skipped: 'the site did not answer' })] })), /the site did not answer not checked/);
  });
});

describe('clean is positive: the lines for each not-a-pass shape, and the crashed-row reason', () => {
  it('the headline and the not-a-pass line name what is wrong, never a pass', () => {
    const line = (name) => state.notAPassLine({ totalIssues: CASES[name].totalIssues, modules: CASES[name].modules, notRun: state.notRunNames({ modules: CASES[name].modules }) });
    assert.equal(state.headlineOf({ totalIssues: undefined, clean: false, cut: null }), 'Result Incomplete');
    assert.equal(state.headlineOf({ totalIssues: 0, clean: false, cut: null, ran: 0 }), 'Nothing Was Checked');
    assert.match(line('noCount'), /did not report an issue count/);
    assert.match(line('emptyModules'), /reported no modules/);
    assert.match(line('errorStatus'), /No issues in the 1 module that ran; 1 did not run\. Not a pass\./);
    assert.match(line('gateNotChecked'), /did not confirm that every module passed/);
    for (const n of ['noCount', 'emptyModules', 'errorStatus', 'gateNotChecked']) assert.doesNotMatch(line(n), /-module|All Clear|passed all/);
  });

  it('a raw missing count stays missing through hydration (never coerced to 0)', () => {
    assert.equal(state.toScanResult({ status: 'complete', modules: FULL }, 'complete').totalIssues, undefined);
    assert.equal(state.toScanResult({ status: 'complete', modules: FULL, totalIssues: 0 }, 'complete').totalIssues, 0);
  });

  it('notRunReason never prints a boolean, a detail line or the raw crash text: a crashed row is "did not complete"', () => {
    assert.equal(state.notRunReason({ status: 'failed', crashed: 'Error: out of memory' }), 'did not complete');
    assert.equal(state.notRunReason({ status: 'failed', crashed: true }), 'did not complete');
    assert.equal(state.notRunReason({ status: 'failed', crashed: true, details: ['src/a.js:3: hardcoded API key'] }), 'did not complete', 'a detail line is a real finding, not the reason');
    assert.doesNotMatch(state.notRunReason({ status: 'failed', crashed: true }), /true/);
    assert.equal(state.notRunReason({ status: 'weird' }), 'no result was reported');
  });

  const rowText = (row) => text(React.createElement(panels.ModuleRows, { modules: [row] }));
  it('rendered: crashed string, crashed true with a real finding in details, crashed true with none', () => {
    const b = rowText(MOD('security', 'failed', { crashed: 'timed out', checks: 0, duration: 0 }));
    assert.match(b, /Security timed out before finishing not checked/);
    const a = rowText(MOD('security', 'failed', { crashed: true, details: ['src/config.js:12: hardcoded API key'], checks: 0, duration: 0 }));
    assert.match(a, /Security stopped with an internal error not checked/);
    assert.doesNotMatch(a, /\btrue\b|hardcoded/, 'neither a boolean nor a finding is the reason');
    const c = rowText(MOD('security', 'failed', { crashed: true, checks: 0, duration: 0 }));
    assert.match(c, /Security stopped with an internal error not checked/);
    assert.doesNotMatch(c, /\btrue\b|: NOT/);
  });

  it('rendered: a row with an unknown status is NOT CHECKED, a passed one is passed, a failed one shows its issues', () => {
    assert.match(rowText(MOD('security', 'weird')), /no result was reported not checked/);
    assert.match(rowText(MOD('security', 'error')), /not checked/);
    assert.match(rowText(MOD('security', 'passed', { checks: 0, duration: 0 })), /passed/);
    assert.match(rowText(MOD('security', 'failed', { issues: 3, details: ['a.js:1 x'] })), /3 issues/);
  });
});

// ---------------------------------------------------------------------------------------------
// The REAL shape of a crashed module's row: a scratch module run through the real runner (src/core/runner.js
// `_runModule`: result.fail(err) + crashed = true) and the real serialiser (cli-engine-runner.js translateResult).
// Measured: the stamp `crashed` is the error text as a STRING, set only when the module recorded no error check; the
// text is in `crashed` (and `skipped` when nothing ran) and NEVER in `details` or `issues`; whatever the module recorded
// before it threw stays as real findings. A module that throws after an error check is not stamped.
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { translateSummary } = require('../website/app/lib/cli-engine-runner.js');
const { extractIssuesFromModules } = loadComponent('app/lib/issue-extractor.ts');

async function realCrashFixture() {
  const runner = new GateTestRunner(new GateTestConfig(ROOT));
  runner.register('warnThenThrow', { run: async (result) => {
    result.addCheck('hardcoded-key', false, { severity: 'warning', file: 'src/a.js', line: 3, message: 'hardcoded API key' });
    result.addCheck('weak-hash', false, { severity: 'warning', file: 'src/b.js', line: 9, message: 'md5 used' });
    throw new Error('boom: out of memory');
  } });
  runner.register('errorThenThrow', { run: async (result) => { result.addCheck('sqli', false, { severity: 'error', file: 'src/c.js', line: 1, message: 'sql injection' }); throw new Error('late boom'); } });
  runner.register('crashOnly', { run: async () => { throw new Error('Cannot read properties of undefined'); } });
  runner.register('fine', { run: async (result) => { result.addCheck('ok', true, {}); } });
  const summary = await runner.run(['warnThenThrow', 'errorThenThrow', 'crashOnly', 'fine']);
  return translateSummary(summary);
}

describe('a crashed row as the real runner and serialiser produce it', () => {
  it('the crash text is only in the stamp (and skipped), never a detail, never an issue; real findings stay', async () => {
    const { modules, totalIssues } = await realCrashFixture();
    const by = Object.fromEntries(modules.map((m) => [m.name, m]));
    assert.equal(by.warnThenThrow.crashed, 'Error: boom: out of memory', 'a string stamp');
    assert.equal(by.warnThenThrow.issues, 2, 'the two findings it recorded are issues; the crash is not');
    assert.equal(by.warnThenThrow.details.length, 2);
    assert.ok(!by.warnThenThrow.details.some((d) => /boom|out of memory/.test(d)), 'the crash text is not in details');
    assert.equal(by.crashOnly.issues, 0);
    assert.equal(by.crashOnly.details, undefined);
    assert.equal(by.crashOnly.crashed, 'Error: Cannot read properties of undefined');
    assert.match(by.crashOnly.skipped, /^did not complete: Error: Cannot read/);
    assert.equal(by.errorThenThrow.crashed, undefined, 'an error check before the throw: not stamped (the engine gate is already BLOCKED on it)');
    assert.equal(totalIssues, 3);
  });

  it('page: findings, count, list and fix set agree; the crash is the row\'s reason only', async () => {
    const { modules, totalIssues } = await realCrashFixture();
    const cut = { status: 'PARTIAL', sentence: '2 modules did not complete.' };
    const run = { modules, partial: { crashed: ['warnThenThrow', 'crashOnly'] } };
    const notRunAll = state.notRunNames(run);
    assert.deepEqual(notRunAll.sort(), ['crashOnly', 'warnThenThrow']);
    const clean = state.isClean({ totalIssues, modules, notRun: notRunAll, cut: cut.status, checked: 'partial' });
    assert.equal(clean, false);
    const scanResult = { totalIssues, completedModules: 2, duration: 1000, modules, checked: 'partial', partial: run.partial };
    const header = text(React.createElement(panels.ScanHeader, { cut, isComplete: true, isExpired: false, isFailed: false, delayed: false, loading: false, lookupError: null, queued: false, repo: 'https://github.com/a/b', notRun: [], notRunAll, clean, scanResult }));
    assert.match(header, /3 Issues Found \(partial scan\)/);
    const rows = text(React.createElement(panels.ModuleRows, { modules }));
    assert.match(rows, /Warn Then Throw ran out of memory · 2 findings recorded before it stopped not checked/);
    assert.match(rows, /Crash Only stopped with an internal error not checked/);
    const findings = text(React.createElement(FindingsPanel, { modules, notChecked: notRunAll, incomplete: false }));
    assert.match(findings, /Errors\s*1/);
    assert.match(findings, /Warnings\s*2/);
    const panes = findings.slice(0, findings.indexOf('Every check that ran'));
    assert.doesNotMatch(panes, /boom|Cannot read properties/, 'the crash text is not a finding');
    const table = findings.slice(findings.indexOf('Every check that ran'));
    assert.match(table, /warnThenThrow ran out of memory not checked/, 'a crashed row is not "passed" in the All checks table');
    assert.doesNotMatch(table, /warnThenThrow passed/);
    // The fix run is built from the FAILED rows' details (extractIssuesFromModules, failedOnly): the one error-level row; a
    // warning-only row is listed but not sent. Both lists come from the same rows, unfiltered, and no crash text is in them.
    const { fixable, unparseable } = extractIssuesFromModules(modules);
    assert.equal(fixable.length + unparseable.length, 1, 'the failed row\'s one finding is sent or listed for manual review');
    assert.ok(![...fixable, ...unparseable].some((i) => /boom|Cannot read properties/.test(JSON.stringify(i))), 'the crash text is never sent to the fix route');
  });

  it('a crash-only run: zero issues, no fix offer, not a pass', async () => {
    const { modules } = await realCrashFixture();
    const only = modules.filter((m) => m.name === 'crashOnly' || m.name === 'fine');
    const notRun = state.notRunNames({ modules: only });
    assert.deepEqual(notRun, ['crashOnly']);
    assert.equal(state.isClean({ totalIssues: 0, modules: only, notRun, cut: null, checked: 'partial' }), false);
    assert.match(state.notAPassLine({ totalIssues: 0, modules: only, notRun }), /No issues in the 1 module that ran; 1 did not run\. Not a pass\./);
    assert.equal(extractIssuesFromModules(only).fixable.length, 0);
  });

  it('CONTROL: details are never filtered: a finding whose text equals another row\'s crash text stays, and non-crashed rows are untouched', () => {
    const rows = [
      { name: 'a', status: 'passed', checks: 1, issues: 1, duration: 1, crashed: 'Error: x', details: ['[warning] src/q.js:1 Error: other'] },
      { name: 'b', status: 'failed', checks: 1, issues: 1, duration: 1, details: ['[error] src/z.js:2 Error: x'] },
    ];
    const before = JSON.stringify(rows);
    const { fixable, unparseable } = extractIssuesFromModules(rows);
    assert.equal(JSON.stringify(rows), before, 'nothing mutated');
    assert.equal(fixable.length + unparseable.length, 1, 'only the failed row is sent (failedOnly); its text equal to the other row\'s crash text is kept');
    assert.match(JSON.stringify([...fixable, ...unparseable]), /Error: x/);
    assert.doesNotMatch(read('website/app/scan/status/page.tsx'), /withoutCrashDetails/);
    assert.doesNotMatch(read('website/app/scan/status/scan-state.ts'), /withoutCrashDetails/);
  });
});
