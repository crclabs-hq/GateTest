'use strict';

// =============================================================================
// scripts/ci-numbers.js - CI cost numbers from the Gluecron runs API (GT-0.2)
// =============================================================================
// computeNumbers is pure, so it is tested on a hand-built runs list whose
// answers are known by counting: a duplicate gate (PR run + push run on one
// sha), a cancelled twin that must NOT count as a duplicate, a still-running
// run, scheduled runs by name, and an empty list that must read NOT CHECKED,
// never a table of zeros (Doctrine #1).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  GATE_NAME, percentile, computeNumbers, computeTimings, readTimings, verifyPage, knownWorkflowNames, workflowNotes, unreachedWorkflows, renderMarkdown, fetchRuns, parseArgs,
} = require('../scripts/ci-numbers.js');

const NOW = Date.parse('2026-10-26T12:00:00Z');
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60000).toISOString();

/** A run created `ago` minutes ago, waiting `wait` s, running `ran` min. */
function run(over) {
  const { ago, wait = 10, ran = 5, ...rest } = over;
  const created = NOW - ago * 60000;
  const started = created + wait * 1000;
  return {
    id: `r-${ago}-${rest.name}-${rest.event}`,
    name: GATE_NAME,
    head_sha: 'aaaaaaaa11111111',
    status: 'success',
    conclusion: 'success',
    event: 'pull_request',
    created_at: new Date(created).toISOString(),
    run_started_at: new Date(started).toISOString(),
    updated_at: new Date(started + ran * 60000).toISOString(),
    ...rest,
  };
}

// 2 days of history is asked for; one run is 3 days old and proves the window is full.
const RUNS = [
  // sha A: PR run + push run, both completed -> a duplicate gate, 8 repeat minutes
  run({ ago: 600, head_sha: 'aaaaaaaa11111111', event: 'pull_request', wait: 20, ran: 10 }),
  run({ ago: 300, head_sha: 'aaaaaaaa11111111', event: 'push', wait: 60, ran: 8 }),
  // sha B: one completed run only
  run({ ago: 200, head_sha: 'bbbbbbbb22222222', event: 'pull_request', wait: 30, ran: 12, conclusion: 'failure', status: 'failure' }),
  // sha C: a cancelled run and a completed one -> NOT a duplicate (the cancelled one did no gate)
  run({ ago: 150, head_sha: 'cccccccc33333333', event: 'pull_request', wait: 5, ran: 1, conclusion: 'cancelled', status: 'cancelled' }),
  run({ ago: 100, head_sha: 'cccccccc33333333', event: 'pull_request', wait: 90, ran: 6 }),
  // still running: counts as a run, has no finished duration
  run({ ago: 5, head_sha: 'dddddddd44444444', event: 'pull_request', wait: 15, ran: 0, status: 'running', conclusion: null }),
  // scheduled runs
  run({ ago: 60, name: 'Estate Probe', event: 'schedule', head_sha: 'ffff' }),
  run({ ago: 90, name: 'Estate Probe', event: 'schedule', head_sha: 'ffff', conclusion: 'failure', status: 'failure' }),
  run({ ago: 120, name: 'Cron Ticks', event: 'schedule', head_sha: 'ffff' }),
  // outside the 2-day window
  run({ ago: 3 * 1440, head_sha: 'eeeeeeee55555555' }),
];

describe('computeNumbers - the fixture, counted by hand', () => {
  const n = computeNumbers(RUNS, { now: NOW, days: 2 });

  it('window: the requested 2 days, full because an older run exists, 9 runs inside it', () => {
    assert.equal(n.checked, true);
    assert.equal(n.window.days, 2);
    assert.equal(n.window.truncated, false);
    assert.equal(n.runsInWindow, 9);
  });

  it('gate runs per day: 6 gate runs over 2 days = 3', () => {
    assert.equal(n.gate.runs, 6);
    assert.equal(n.gate.perDay, 3);
    assert.deepEqual(n.gate.byEvent, { pull_request: 5, push: 1 });
    assert.equal(n.gate.byConclusion.cancelled, 1);
    assert.equal(n.gate.byConclusion.running, 1, 'a run with no conclusion yet is counted by its status');
  });

  it('run minutes use only runs that concluded success or failure: 10, 8, 12, 6 -> p50 8, p95 12, n=4', () => {
    assert.deepEqual([n.gate.minutes.n, n.gate.minutes.p50, n.gate.minutes.p95], [4, 8, 12]);
  });

  it('queue wait uses every gate run that started: 20, 60, 30, 5, 90, 15 s -> p50 20, p95 90, n=6', () => {
    assert.deepEqual([n.gate.queueWaitSeconds.n, n.gate.queueWaitSeconds.p50, n.gate.queueWaitSeconds.p95], [6, 20, 90]);
  });

  it('duplicate gates: only sha A (PR + push, both completed); the cancelled twin on sha C is not one', () => {
    const d = n.gate.duplicates;
    assert.equal(d.completedShas, 3, 'A, B and C each have a completed gate');
    assert.equal(d.duplicateShas, 1);
    assert.equal(d.extraRuns, 1);
    assert.equal(d.extraMinutes, 8, 'the later (push) run of sha A ran 8 minutes');
    assert.deepEqual(d.examples, [{ sha: 'aaaaaaaa', events: 'pull_request+push' }]);
  });

  it('scheduled runs per day by workflow: Estate Probe 2 (1 failed), Cron Ticks 1; 3 in all = 1.5 a day', () => {
    const s = n.scheduled;
    assert.equal(s.runs, 3);
    assert.equal(s.perDay, 1.5);
    assert.deepEqual(s.byWorkflow.map((w) => [w.name, w.runs, w.perDay, w.failed]), [['Estate Probe', 2, 1, 1], ['Cron Ticks', 1, 0.5, 0]]);
  });

  it('CONTROL - the duplicate detector does not fire on distinct shas', () => {
    const distinct = [
      run({ ago: 10, head_sha: '1111', event: 'pull_request' }),
      run({ ago: 20, head_sha: '2222', event: 'push' }),
      run({ ago: 30, head_sha: '3333', event: 'pull_request' }),
      run({ ago: 3 * 1440, head_sha: '4444' }),
    ];
    const d = computeNumbers(distinct, { now: NOW, days: 2 }).gate.duplicates;
    assert.deepEqual([d.duplicateShas, d.extraRuns, d.extraMinutes], [0, 0, 0]);
  });
});

describe('computeNumbers - the third state', () => {
  it('an empty list is NOT CHECKED, not zeros', () => {
    const n = computeNumbers([], { now: NOW, days: 2 });
    assert.equal(n.checked, false);
    assert.match(n.reason, /runs list is empty/);
    const md = renderMarkdown(n, { generatedAt: '2026-10-26T12:00:00Z', repo: 'o/r', runsUrl: 'U', command: 'cmd', notes: ['the runs API answered HTTP 502 on page 1'] });
    assert.match(md, /## NOT CHECKED/);
    assert.match(md, /the runs list is empty/);
    assert.match(md, /HTTP 502/);
    assert.doesNotMatch(md, /Runs per day|\| 0 \|/, 'no table of zeros');
  });

  it('a list with no gate run says the gate is NOT CHECKED but still counts the scheduled runs', () => {
    const n = computeNumbers([RUNS[6], RUNS[7], RUNS[9]], { now: NOW, days: 2 });
    assert.equal(n.checked, true);
    assert.equal(n.gate.checked, false);
    assert.match(n.gate.reason, /no "CI — merge gate" runs/);
    assert.equal(n.scheduled.runs, 2);
    assert.match(renderMarkdown(n, { generatedAt: 'g', repo: 'o/r', runsUrl: 'U', command: 'c' }), /every gate number \| NOT CHECKED/);
  });

  it('a window the API could not fill is marked shorter than asked, and per-day uses the covered time', () => {
    const young = [run({ ago: 60 * 24 }), run({ ago: 120 })];
    const n = computeNumbers(young, { now: NOW, days: 7 });
    assert.equal(n.window.truncated, true);
    assert.equal(n.window.days, 1);
    assert.equal(n.gate.perDay, 2);
    assert.match(renderMarkdown(n, { generatedAt: 'g', repo: 'o/r', runsUrl: 'U', command: 'c' }), /Window shorter than asked/);
  });

  it('runs that are all older than the window are NOT CHECKED', () => {
    const n = computeNumbers([run({ ago: 10 * 1440 })], { now: NOW, days: 2 });
    assert.equal(n.checked, false);
    assert.match(n.reason, /no run was created in the last 2 day/);
  });

  it('a duration that cannot be read is NOT CHECKED for that number only', () => {
    const noTimes = RUNS.slice(0, 2).map((r) => ({ ...r, run_started_at: null, updated_at: null }));
    const n = computeNumbers([...noTimes, RUNS[9]], { now: NOW, days: 2 });
    assert.equal(n.gate.minutes.checked, false);
    assert.equal(n.gate.queueWaitSeconds.checked, false);
    assert.equal(n.gate.perDay, 1);
  });
});

describe('percentile (nearest rank)', () => {
  it('1..100: p50 is 50, p95 is 95; one value is its own p95; empty is null', () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(v, 50), 50);
    assert.equal(percentile(v, 95), 95);
    assert.equal(percentile([7], 95), 7);
    assert.equal(percentile([], 50), null);
  });
});

describe('renderMarkdown - the page', () => {
  const md = renderMarkdown(computeNumbers(RUNS, { now: NOW, days: 2 }), {
    generatedAt: '2026-10-26T12:00:00.000Z', repo: 'ccantynz/gatetest', runsUrl: 'https://gluecron.com/api/v2/repos/ccantynz/gatetest/actions/runs?per_page=100&page=N', command: 'node scripts/ci-numbers.js',
  });

  it('says it is generated and not to hand-edit it, and names the window and the command', () => {
    assert.match(md, /GENERATED by scripts\/ci-numbers\.js - do not hand-edit/);
    assert.match(md, /Generated file - do not hand-edit/);
    assert.match(md, /Window:\*\* 2026-10-24T12:00:00\.000Z to 2026-10-26T12:00:00\.000Z \(2 days, 9 runs/);
    assert.match(md, /Regenerate with `node scripts\/ci-numbers\.js`/);
  });

  it('every gate number row carries a source', () => {
    const rows = md.split('\n').filter((l) => /^\| (Gate runs per day|Run minutes|Queue wait|Duplicate gates) /.test(l));
    assert.equal(rows.length, 4);
    for (const r of rows) assert.equal(r.split('|').filter((c) => c.trim()).length, 3, `three cells (number, value, source): ${r}`);
    assert.match(md, /Run minutes \| p50 8 min \/ p95 12 min \(n=4\)/);
    assert.match(md, /Queue wait \| p50 20 s \/ p95 90 s \(n=6\)/);
    assert.match(md, /1 of 3 head shas had more than one completed gate/);
  });

  it('lists scheduled runs per day by workflow and says what it did not measure', () => {
    assert.match(md, /\| Estate Probe \| 1 \| 2 \| 1 \|/);
    assert.match(md, /\*\*all scheduled workflows\*\* \| \*\*1\.5\*\*/);
    assert.match(md, /## Not checked[\s\S]*MB downloaded and per-step timings/);
  });
});

describe('fetchRuns - paging, failure and the token', () => {
  const TOKEN = 'secret-token-value-123';
  const page = (rows) => ({ ok: true, status: 200, json: async () => ({ workflow_runs: rows }) });
  const rowsAt = (...agos) => agos.map((ago) => run({ ago }));

  it('pages until a run older than the window appears, sends the token as a bearer header only', async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, auth: init.headers.authorization });
      return page(url.endsWith('page=1') ? rowsAt(10, 20) : rowsAt(30, 3 * 1440));
    };
    const r = await fetchRuns({ token: TOKEN, days: 2, now: NOW, perPage: 2, knownWorkflows: [GATE_NAME], fetchImpl });
    assert.equal(r.error, null);
    assert.equal(r.pages, 2);
    assert.equal(r.runs.length, 4);
    assert.match(calls[0].url, /\/api\/v2\/repos\/ccantynz\/gatetest\/actions\/runs\?per_page=2&page=1$/);
    assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
    assert.ok(!calls.some((c) => c.url.includes(TOKEN)), 'the token is never in a URL');
  });

  it('no token: nothing is fetched and the reason says so', async () => {
    let called = false;
    const r = await fetchRuns({ token: '', fetchImpl: async () => { called = true; return page([]); } });
    assert.equal(called, false);
    assert.match(r.error, /MERJAX_TOKEN \(or GLUECRON_TOKEN\) is not set/);
    assert.deepEqual(r.runs, []);
  });

  it('an HTTP error or a network failure is an error with the runs read so far, never a throw, and never carries the token', async () => {
    const http = await fetchRuns({ token: TOKEN, days: 2, now: NOW, perPage: 2, fetchImpl: async () => ({ ok: false, status: 401 }) });
    assert.match(http.error, /HTTP 401 on page 1/);
    const net = await fetchRuns({ token: TOKEN, days: 2, now: NOW, perPage: 2, fetchImpl: async () => { const e = new Error('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; } });
    assert.match(net.error, /could not be reached on page 1 \(ECONNREFUSED\)/);
    for (const r of [http, net]) assert.ok(!JSON.stringify(r).includes(TOKEN));
  });

  it('an answer without workflow_runs is an error, and hitting the page cap says so', async () => {
    const bad = await fetchRuns({ token: TOKEN, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ message: 'nope' }) }) });
    assert.match(bad.error, /no workflow_runs array/);
    const capped = await fetchRuns({ token: TOKEN, days: 2, now: NOW, perPage: 1, maxPages: 2, fetchImpl: async () => page(rowsAt(10)) });
    assert.match(capped.error, /stopped at 2 pages before reaching 2 day/);
    assert.equal(capped.runs.length, 2);
  });
});

describe('parseArgs', () => {
  it('defaults, overrides, and a bad repo or flag is an error', () => {
    assert.deepEqual(parseArgs([]), { days: 7, repo: 'ccantynz/gatetest', out: 'docs/ops/CI-NUMBERS.md', maxPages: 1000, stdout: false, timings: null });
    assert.equal(parseArgs(['--days', '3', '--stdout']).days, 3);
    assert.throws(() => parseArgs(['--repo', 'nonsense']), /usage/);
    assert.throws(() => parseArgs(['--days', '0']), /usage/);
    assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  });
});

describe('fetchRuns - read per workflow, not by page 1 order (watch-runs-listing-pagination)', () => {
  const page = (rows) => ({ ok: true, status: 200, json: async () => ({ workflow_runs: rows }) });

  it('does not stop on the first page that holds an old run: a slow schedule is still ahead of the window', async () => {
    // Listing is ordered by per-workflow run number. Page 1 has a gate run from
    // 3 days ago (old) but the Estate Probe has only reached 1 day back.
    const pages = [
      [run({ ago: 10 }), run({ ago: 3 * 1440 }), run({ ago: 60, name: 'Estate Probe', event: 'schedule' })],
      [run({ ago: 1440, name: 'Estate Probe', event: 'schedule' }), run({ ago: 90 }), run({ ago: 95 })],
      [run({ ago: 3 * 1440, name: 'Estate Probe', event: 'schedule' })],
    ];
    let n = 0;
    const r = await fetchRuns({ token: 't', days: 2, now: NOW, perPage: 3, fetchImpl: async () => page(pages[n++]) });
    assert.equal(r.error, null);
    assert.equal(r.pages, 3, 'paged on past the first old gate run');
    assert.equal(r.runs.length, 7);
  });
});

describe('computeTimings / readTimings - per-file durations from run-tests.js --timings', () => {
  const recs = [{ file: 'a.test.js', ms: 100, status: 'pass' }, { file: 'b.test.js', ms: 900, status: 'pass' }, { file: 'c.test.js', ms: 300, status: 'fail' }];

  it('counts files, sums, takes percentiles and names the slowest', () => {
    const t = computeTimings(recs, 'timings.json');
    assert.deepEqual([t.checked, t.files, t.totalSeconds, t.p50ms, t.p95ms], [true, 3, 1.3, 300, 900]);
    assert.equal(t.slowest[0].file, 'b.test.js');
  });

  it('nothing to read is NOT CHECKED with a reason, never zeros', () => {
    assert.equal(computeTimings([], 'x').checked, false);
    assert.match(readTimings(null).reason, /no durations file was given/);
    assert.match(readTimings('/nonexistent/timings.json').reason, /could not be read/);
  });
});

describe('verifyPage - a hand-typed number fails', () => {
  const meta = { generatedAt: '2026-10-26T12:00:00.000Z', repo: 'ccantynz/gatetest', runsUrl: 'https://example.invalid/runs', command: 'node scripts/ci-numbers.js', timings: computeTimings([{ file: 'a', ms: 5 }], 't.json') };
  const md = renderMarkdown(computeNumbers(RUNS, { now: NOW, days: 2 }), meta);

  it('the generator output verifies (control)', () => {
    assert.deepEqual(verifyPage(md), { ok: true });
    assert.match(md, /Test file durations/);
  });

  it('editing a gate number, a scheduled number or a timing number is caught', () => {
    for (const [from, to] of [['p50 8 min', 'p50 3 min'], ['| Estate Probe | 1 | 2 | 1 |', '| Estate Probe | 9 | 2 | 1 |'], ['| Files timed | 1 |', '| Files timed | 7 |']]) {
      assert.ok(md.includes(from), `fixture contains ${from}`);
      const v = verifyPage(md.replace(from, to));
      assert.equal(v.ok, false, from);
      assert.match(v.reason, /hand-edited/);
    }
  });

  it('a page with no data block, or a damaged one, fails', () => {
    assert.equal(verifyPage(md.replace(/<!-- ci-numbers-data:.*-->/, '')).ok, false);
    assert.equal(verifyPage(md.replace(/ci-numbers-data: ./, 'ci-numbers-data: !')).ok, false);
  });

  it('a NOT CHECKED page (no runs) also round-trips', () => {
    const nc = renderMarkdown(computeNumbers([], { now: NOW }), { ...meta, timings: undefined, notes: ['GLUECRON_TOKEN is not set'] });
    assert.deepEqual(verifyPage(nc), { ok: true });
    assert.equal(verifyPage(nc.replace('is not set', 'is set')).ok, false);
  });
});

describe('.gluecron/workflows/ci-numbers.yml - the job token can read the runs list', () => {
  // Gluecron's job token answers GET /actions/runs only with actions:read
  // (merjax.com src/lib/workflow-token.ts, the `actions` allowlist rows). With
  // `contents: read` alone every run read HTTP 403 on page 1 and published
  // NOT CHECKED (repair issues #22344, #22821).
  it('grants actions: read in its permissions block', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const yml = fs.readFileSync(path.join(__dirname, '..', '.gluecron', 'workflows', 'ci-numbers.yml'), 'utf8');
    const lines = yml.split('\n');
    const start = lines.findIndex((l) => l === 'permissions:');
    assert.notEqual(start, -1, 'ci-numbers.yml has no top-level permissions: block');
    const block = [];
    for (let i = start + 1; i < lines.length && /^\s+\S/.test(lines[i]); i += 1) block.push(lines[i].trim());
    assert.ok(block.includes('actions: read') || block.includes('actions: write'), `permissions block is [${block.join(', ')}]`);
  });
});

describe('the committed docs/ops/CI-NUMBERS.md', () => {
  it('is exactly what the generator produces from its own data (no hand-typed number)', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const md = fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'CI-NUMBERS.md'), 'utf8');
    assert.deepEqual(verifyPage(md), { ok: true });
  });
});

describe('fetchRuns - a workflow whose runs sit on a later page', () => {
  const NOWX = Date.parse('2026-11-02T00:00:00Z');
  const oldAt = new Date(NOWX - 20 * 86400000).toISOString();
  const recAt = new Date(NOWX - 3600000).toISOString();
  const mk = (name, created_at) => ({ name, created_at });
  const pages = { 1: [mk('A', oldAt), mk('A', oldAt)], 2: [mk('A', oldAt), mk('A', oldAt)], 3: [mk('B', recAt), mk('B', recAt)] };
  const fetchImpl = async (u) => ({ ok: true, status: 200, json: async () => ({ workflow_runs: pages[+/&page=(\d+)/.exec(u)[1]] || [] }) });

  it('the reviewer repro: B on page 3 is read, by default and with no known workflows at all', async () => {
    for (const knownWorkflows of [undefined, [], ['A', 'B']]) {
      const r = await fetchRuns({ token: 'x', days: 7, now: NOWX, perPage: 2, knownWorkflows, fetchImpl });
      assert.equal(r.error, null);
      assert.equal(r.exhausted, true);
      assert.equal(r.runs.filter((x) => x.name === 'B').length, 2, JSON.stringify(knownWorkflows));
    }
  });

  it('a known workflow absent from an exhausted listing is a measured "no run"; at the page cap it is NOT CHECKED', async () => {
    const done = await fetchRuns({ token: 'x', days: 7, now: NOWX, perPage: 2, knownWorkflows: ['A', 'B', 'C'], fetchImpl });
    assert.equal(done.exhausted, true);
    assert.deepEqual(done.unreached, []);
    assert.match(workflowNotes(done, ['A', 'B', 'C'], 7, NOWX).join('\n'), /No run in the listing[^\n]*: C/);
    const capped = await fetchRuns({ token: 'x', days: 7, now: NOWX, perPage: 2, maxPages: 2, knownWorkflows: ['A', 'B'], fetchImpl });
    assert.match(capped.error, /stopped at 2 pages/);
    assert.deepEqual(capped.unreached, ['B']);
    const note = workflowNotes(capped, ['A', 'B'], 7, NOWX).join('\n');
    assert.match(note, /NOT CHECKED[^\n]*: B/);
    assert.doesNotMatch(note, /No run in the listing/);
  });

  it('the default page cap reads past a listing of the measured length (issue #22344)', async () => {
    // 2026-11-20: the live listing held ~11,000 runs (~110 pages of 100) and
    // grows ~12 pages a week; the weekly digest's older run sat past page 60,
    // so the old default cap stopped short and the run went red. 150 pages of
    // a busy workflow, then the weekly one, then the end of the listing.
    const busy = 150;
    const fetchLong = async (u) => {
      const n = +/&page=(\d+)/.exec(u)[1];
      const rows = n <= busy ? [mk('A', recAt), mk('A', oldAt)] : n === busy + 1 ? [mk('W', oldAt)] : [];
      return { ok: true, status: 200, json: async () => ({ workflow_runs: rows }) };
    };
    const r = await fetchRuns({ token: 'x', days: 7, now: NOWX, perPage: 2, knownWorkflows: ['A', 'W'], fetchImpl: fetchLong });
    assert.equal(r.error, null);
    assert.deepEqual(r.unreached, []);
    assert.equal(r.pages, busy + 1);
    assert.ok(parseArgs([]).maxPages >= 500, `default --max-pages ${parseArgs([]).maxPages} is below 500`);
  });

  it('knownWorkflowNames reads the repo\'s own workflow names (the CI gate among them)', () => {
    assert.ok(knownWorkflowNames().includes(GATE_NAME));
    assert.deepEqual(knownWorkflowNames('/nonexistent-dir'), []);
    assert.deepEqual(unreachedWorkflows([], 1, ['Z']), ['Z']);
  });
});
