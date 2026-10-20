'use strict';
/**
 * scripts/ops/blocking-on-craig.js — the Craig-only queue cannot render an
 * invalid list, and the rendered list cannot omit an item or lie about its
 * age. Control pairs: the committed seed passes; a duplicate id, a bad date,
 * a missing step, a bad priority, an unknown key and a dangling dependency
 * each FAIL with a message naming the item. Age is computed, not typed. The
 * markdown carries every open title and the same oldest-days figure the
 * summary line (and the issue title) carry.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ops', 'blocking-on-craig.js');
const boc = require(SCRIPT);

const TODAY = '2026-09-16';

/** A small valid fixture; each control mutates a deep copy of it. */
function fixture() {
  return {
    updated: '2026-09-16',
    items: [
      {
        id: 'alpha-one', title: 'Alpha title', since: '2026-09-13',
        unblocks: 'alpha unblocks', step: 'click alpha', where: 'https://example.test/alpha',
        priority: 1, done: false,
      },
      {
        id: 'beta-two', title: 'Beta title', since: '2026-05-14',
        unblocks: 'beta unblocks', step: 'click beta', where: 'https://example.test/beta',
        priority: 2, done: false, after: ['alpha-one'],
      },
      {
        id: 'gamma-done', title: 'Gamma finished', since: '2026-09-01',
        unblocks: 'nothing now', step: 'already clicked', where: 'n/a',
        priority: 3, done: true,
      },
    ],
  };
}

function run(args, cwd) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: cwd || path.join(__dirname, '..'), encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('blocking-on-craig — validation control pairs', () => {
  it('NEGATIVE: the committed seed validates and has items', () => {
    const data = boc.load(boc.DEFAULT_FILE);
    assert.deepEqual(boc.validate(data), []);
    assert.ok(data.items.length >= 10, `seed has ${data.items.length} items`);
    assert.ok(boc.isIsoDate(data.updated));
  });

  it('NEGATIVE: the fixture validates', () => {
    assert.deepEqual(boc.validate(fixture()), []);
  });

  it('POSITIVE: a duplicate id fails and names the id', () => {
    const d = fixture();
    d.items[1].id = 'alpha-one';
    const errors = boc.validate(d);
    assert.ok(errors.some((e) => /duplicate id "alpha-one"/.test(e)), errors.join('\n'));
  });

  it('POSITIVE: a bad date fails — impossible day, wrong format, non-string', () => {
    for (const bad of ['2026-13-40', '2026-02-30', '16/09/2026', '2026-9-3', 20260913]) {
      const d = fixture();
      d.items[0].since = bad;
      const errors = boc.validate(d);
      assert.ok(errors.some((e) => /item "alpha-one": "since"/.test(e)), `${JSON.stringify(bad)}: ${errors.join('\n')}`);
    }
    const top = fixture();
    top.updated = 'yesterday';
    assert.ok(boc.validate(top).some((e) => /"updated" must be an ISO date/.test(e)));
  });

  it('POSITIVE: a missing or empty step fails', () => {
    const missing = fixture();
    delete missing.items[0].step;
    assert.ok(boc.validate(missing).some((e) => /item "alpha-one" is missing "step"/.test(e)));
    const empty = fixture();
    empty.items[0].step = '   ';
    assert.ok(boc.validate(empty).some((e) => /item "alpha-one": "step" must not be empty/.test(e)));
  });

  it('POSITIVE: priority outside 1..3 or non-integer fails', () => {
    for (const bad of [0, 4, 1.5, '1']) {
      const d = fixture();
      d.items[0].priority = bad;
      assert.ok(boc.validate(d).some((e) => /item "alpha-one": "priority"/.test(e)), `priority ${JSON.stringify(bad)}`);
    }
  });

  it('POSITIVE: a non-kebab id, an unknown key, and a non-boolean done fail', () => {
    const id = fixture();
    id.items[0].id = 'Alpha_One';
    assert.ok(boc.validate(id).some((e) => /kebab-case/.test(e)));
    const key = fixture();
    key.items[0].steps = 'typo for step';
    assert.ok(boc.validate(key).some((e) => /unknown key "steps"/.test(e)));
    const done = fixture();
    done.items[0].done = 'false';
    assert.ok(boc.validate(done).some((e) => /"done" must be a boolean/.test(e)));
  });

  it('POSITIVE: "after" naming an unknown id or itself fails; since after updated fails', () => {
    const dangling = fixture();
    dangling.items[1].after = ['nope'];
    assert.ok(boc.validate(dangling).some((e) => /"after" names unknown id "nope"/.test(e)));
    const self = fixture();
    self.items[0].after = ['alpha-one'];
    assert.ok(boc.validate(self).some((e) => /must not name itself/.test(e)));
    const future = fixture();
    future.items[0].since = '2026-09-17';
    assert.ok(boc.validate(future).some((e) => /is after "updated"/.test(e)));
  });

  it('POSITIVE: the wrong top-level shape fails without throwing', () => {
    assert.ok(boc.validate(null).length > 0);
    assert.ok(boc.validate([]).length > 0);
    assert.ok(boc.validate({ updated: '2026-09-16', items: 'no' }).some((e) => /"items" must be an array/.test(e)));
    assert.ok(boc.validate({ updated: '2026-09-16', items: [42] }).some((e) => /item #0 must be an object/.test(e)));
  });
});

describe('blocking-on-craig — age is computed from since, never typed', () => {
  it('counts whole days, clamps the future to 0, and crosses a leap day', () => {
    assert.equal(boc.ageDays('2026-09-13', '2026-09-16'), 3);
    assert.equal(boc.ageDays('2026-09-16', '2026-09-16'), 0);
    assert.equal(boc.ageDays('2026-09-20', '2026-09-16'), 0);
    assert.equal(boc.ageDays('2026-05-14', '2026-09-16'), 125);
    assert.equal(boc.ageDays('2028-02-28', '2028-03-01'), 2);
    assert.throws(() => boc.ageDays('not-a-date', TODAY), TypeError);
  });

  it('the summary excludes done items and finds the oldest open one', () => {
    const s = boc.summarize(fixture(), TODAY);
    assert.equal(s.count, 2);
    assert.equal(s.oldestId, 'beta-two');
    assert.equal(s.oldestDays, 125);
    assert.equal(s.line, '2 items blocking, oldest 125 days');
    assert.equal(s.issueTitle, 'Blocking on Craig — 2 items, oldest 125 days');
  });

  it('singulars and the empty queue read correctly', () => {
    assert.equal(boc.summaryLine({ count: 1, oldestDays: 1 }), '1 item blocking, oldest 1 day');
    const empty = fixture();
    for (const item of empty.items) item.done = true;
    const s = boc.summarize(empty, TODAY);
    assert.equal(s.count, 0);
    assert.equal(s.line, '0 items blocking');
    assert.equal(s.issueTitle, 'Blocking on Craig — 0 items');
  });
});

describe('blocking-on-craig — markdown carries every title and the oldest-days figure', () => {
  it('renders the seed with every open title, the summary line and the oldest age', () => {
    const data = boc.load(boc.DEFAULT_FILE);
    const md = boc.render(data, TODAY);
    const s = boc.summarize(data, TODAY);
    for (const item of data.items.filter((i) => !i.done)) {
      assert.ok(md.includes(`### ${item.title}`), `title missing: ${item.title}`);
      assert.ok(md.includes(`\`${item.id}\``), `id missing: ${item.id}`);
      assert.ok(md.includes(item.step), `step missing: ${item.id}`);
    }
    assert.ok(md.includes(`**${s.line}**`), `summary line missing: ${s.line}`);
    assert.ok(md.includes(`oldest ${s.oldestDays} days`));
    assert.ok(md.includes(`waiting **${s.oldestDays} days** (since ${s.oldestSince})`));
    assert.ok(md.indexOf('## P1') < md.indexOf('## P2'), 'P1 renders before P2');
    assert.ok(md.includes(`(updated ${data.updated})`), `updated stamp missing: ${data.updated}`);
  });

  it('done items render struck through, oldest-first within a priority, and dependencies show', () => {
    const md = boc.render(fixture(), TODAY);
    assert.ok(md.includes('- ~~Gamma finished~~ (`gamma-done`)'));
    assert.ok(!md.includes('### Gamma finished'));
    assert.ok(md.includes('- **After:** `alpha-one`'));
    assert.ok(md.includes('waiting **3 days** (since 2026-09-13)'));
    assert.ok(md.includes('waiting **125 days** (since 2026-05-14)'));
  });

  it('an empty queue renders the zero line and no priority sections', () => {
    const empty = fixture();
    for (const item of empty.items) item.done = true;
    const md = boc.render(empty, TODAY);
    assert.ok(md.includes('**0 items blocking.**'));
    assert.ok(!md.includes('## P1'));
    assert.ok(md.includes('## Done (3)'));
  });
});

describe('blocking-on-craig — CLI exit codes', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-boc-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('--check passes the seed and reports the summary on stderr', () => {
    const r = run(['--check', '--today', TODAY]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /OK — \d+ items in .*blocking-on-craig\.json; \d+ items blocking, oldest \d+ days/);
  });

  it('--check exits 1 on an invalid file and names the problem', () => {
    const bad = fixture();
    bad.items[1].id = 'alpha-one';
    delete bad.items[1].after; // keep this an exact two-error control (the rename would also make `after` self-referential)
    delete bad.items[0].step;
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, JSON.stringify(bad));
    const r = run(['--check', '--file', file]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /INVALID \(2 errors\)/);
    assert.match(r.stderr, /duplicate id "alpha-one"/);
    assert.match(r.stderr, /is missing "step"/);
  });

  it('--json and --markdown validate first, then agree with the library', () => {
    const file = path.join(dir, 'good.json');
    fs.writeFileSync(file, JSON.stringify(fixture()));
    const j = run(['--json', '--file', file, '--today', TODAY]);
    assert.equal(j.code, 0, j.stderr);
    const parsed = JSON.parse(j.stdout);
    assert.equal(parsed.summary.count, 2);
    assert.equal(parsed.summary.oldestDays, 125);
    assert.equal(parsed.summary.issueTitle, 'Blocking on Craig — 2 items, oldest 125 days');
    assert.equal(parsed.items.find((i) => i.id === 'alpha-one').ageDays, 3);
    const m = run(['--markdown', '--file', file, '--today', TODAY]);
    assert.equal(m.code, 0, m.stderr);
    assert.equal(m.stdout, boc.render(fixture(), TODAY));
    const invalid = run(['--json', '--file', file, '--today', 'soon']);
    assert.equal(invalid.code, 2);
    const missing = run(['--json', '--file', path.join(dir, 'nope.json')]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /cannot read/);
  });
});

// ---------------------------------------------------------------------------
// --sync-issue: the host-neutral replacement for the `gh` shell in the
// GitHub workflow. Run against a stubbed fetch that behaves like a small
// issue tracker; nothing touches the network.
// ---------------------------------------------------------------------------

const { createClient } = require('../scripts/ops/forge-rest');

const GLUE_V3 = 'https://gluecron.test/api/v3';
const SYNC_ENV = { GITHUB_API_URL: GLUE_V3, GLUECRON_API_URL: 'https://gluecron.test/api/v2', GITHUB_TOKEN: 'gcwt_x', GITHUB_REPOSITORY: 'ccantynz/gatetest', GITHUB_RUN_ID: '42', GITHUB_SERVER_URL: 'https://gluecron.test' };

function issueTracker(initial = {}) {
  const state = { labels: initial.labels || [], issues: initial.issues || [], next: 1 };
  const calls = [];
  const reply = (status, data) => ({ status, statusText: String(status), text: async () => JSON.stringify(data) });
  async function fetchImpl(url, init) {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const p = u.pathname.replace(/^.*\/repos\/[^/]+\/[^/]+/, '');
    calls.push({ method: init.method, origin: u.origin, path: p, body });
    if (initial.status) return reply(initial.status, { message: 'forced' });
    if (init.method === 'GET' && p === '/labels') return reply(200, state.labels.map((name) => ({ name })));
    if (init.method === 'POST' && p === '/labels') { state.labels.push(body.name); return reply(201, {}); }
    if (init.method === 'GET' && p === '/issues') {
      const want = u.searchParams.get('labels');
      return reply(200, state.issues.filter((i) => i.state === 'open' && (!want || i.labels.some((l) => l.name === want))));
    }
    if (init.method === 'POST' && p === '/issues') {
      const issue = { number: state.next++, title: body.title, body: body.body, state: 'open', labels: body.labels.map((name) => ({ name })) };
      state.issues.push(issue);
      return reply(201, issue);
    }
    const m = /^\/issues\/(\d+)$/.exec(p);
    if (init.method === 'PATCH' && m) {
      const issue = state.issues.find((i) => i.number === Number(m[1]));
      Object.assign(issue, body);
      return reply(200, issue);
    }
    if (init.method === 'POST' && /^\/issues\/\d+\/comments$/.test(p)) return reply(201, {});
    return reply(404, { message: `no route ${init.method} ${p}` });
  }
  return { fetchImpl, calls, state };
}

function sink() {
  const out = { stdout: '', stderr: '' };
  return { out, io: { stdout: { write: (s) => { out.stdout += s; } }, stderr: { write: (s) => { out.stderr += s; } } } };
}

describe('blocking-on-craig --sync-issue — idempotent, honest, host-neutral', () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-boc-sync-')); });
  after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  function fileOf(data) {
    const file = path.join(dir, `q-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  }
  async function sync(tracker, file, env = SYNC_ENV) {
    const s = sink();
    const client = createClient({ env, fetchImpl: tracker.fetchImpl });
    const code = await boc.syncMain(['--sync-issue', '--file', file, '--today', TODAY], s.io, { client, env });
    return { code, ...s.out };
  }

  it('POSITIVE: an open queue creates ONE labelled issue titled from the summary, on the Gluecron base', async () => {
    const t = issueTracker();
    const r = await sync(t, fileOf(fixture()));
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /created #1: Blocking on Craig — 2 items, oldest 125 days/);
    assert.equal(t.state.issues.length, 1);
    assert.deepEqual(t.state.issues[0].labels, [{ name: boc.ISSUE_LABEL }]);
    assert.ok(t.state.issues[0].body.startsWith(boc.ISSUE_MARKER));
    assert.ok(t.state.issues[0].body.includes('### Alpha title'));
    assert.ok(t.state.issues[0].body.includes('run 42 at https://gluecron.test/ccantynz/gatetest/actions'));
    assert.ok(t.calls.every((c) => c.origin === 'https://gluecron.test'));
  });

  it('CONTROL: running again with the same queue creates nothing and says it is current', async () => {
    const t = issueTracker();
    const file = fileOf(fixture());
    await sync(t, file);
    const writesBefore = t.calls.filter((c) => c.method !== 'GET').length;
    const r = await sync(t, file);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /#1 already current/);
    assert.equal(t.calls.filter((c) => c.method !== 'GET').length, writesBefore);
    assert.equal(t.state.issues.length, 1);
  });

  it('a changed queue updates the same issue in place', async () => {
    const t = issueTracker();
    await sync(t, fileOf(fixture()));
    const smaller = fixture();
    smaller.items[1].done = true;
    const r = await sync(t, fileOf(smaller));
    assert.match(r.stdout, /updated #1: Blocking on Craig — 1 item, oldest 3 days/);
    assert.equal(t.state.issues.length, 1);
    assert.equal(t.state.issues[0].title, 'Blocking on Craig — 1 item, oldest 3 days');
  });

  it('an empty queue closes the managed issue; with none open it says so and does nothing', async () => {
    const t = issueTracker();
    await sync(t, fileOf(fixture()));
    const empty = fixture();
    for (const item of empty.items) item.done = true;
    const r = await sync(t, fileOf(empty));
    assert.match(r.stdout, /closed #1 — queue is empty/);
    assert.equal(t.state.issues[0].state, 'closed');
    const again = await sync(t, fileOf(empty));
    assert.equal(again.code, 0);
    assert.match(again.stdout, /nothing to do/);
  });

  it('NEVER writes to main: the sync touches only the issue and label API', async () => {
    const t = issueTracker();
    await sync(t, fileOf(fixture()));
    for (const c of t.calls) assert.match(c.path, /^\/(issues|labels)/, `${c.method} ${c.path}`);
  });

  it('NOT CHECKED: no token exits 3, prints why, and touches nothing', async () => {
    const t = issueTracker();
    const r = await sync(t, fileOf(fixture()), { ...SYNC_ENV, GITHUB_TOKEN: '' });
    assert.equal(r.code, 3);
    assert.match(r.stdout, /NOT CHECKED — no token/);
    assert.match(r.stdout, /issue was not updated/);
    assert.equal(t.calls.length, 0);
  });

  it('NOT CHECKED: a refused token (403) exits 3, never 0', async () => {
    const t = issueTracker({ status: 403 });
    const r = await sync(t, fileOf(fixture()));
    assert.equal(r.code, 3);
    assert.match(r.stdout, /NOT CHECKED — .*refused \(HTTP 403\)/);
  });

  it('CONTROL: a host error (500) is FAILED with exit 1, a different word from NOT CHECKED', async () => {
    const t = issueTracker({ status: 500 });
    const r = await sync(t, fileOf(fixture()));
    assert.equal(r.code, 1);
    assert.match(r.stdout, /FAILED — /);
    assert.doesNotMatch(r.stdout, /NOT CHECKED/);
  });

  it('an invalid queue exits 1 BEFORE any API call', async () => {
    const t = issueTracker();
    const bad = fixture();
    delete bad.items[0].step;
    const r = await sync(t, fileOf(bad));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /issue was not touched/);
    assert.equal(t.calls.length, 0);
  });

  it('the real CLI with no token exits 3 (the exit code the workflow step turns red on)', () => {
    const file = fileOf(fixture());
    const env = { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', GITHUB_API_URL: 'http://127.0.0.1:1', GITHUB_REPOSITORY: 'o/r' };
    const r = spawnSync(process.execPath, [SCRIPT, '--sync-issue', '--file', file, '--today', TODAY], { encoding: 'utf8', env });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout, /NOT CHECKED/);
  });

  it('the synchronous main() refuses --sync-issue instead of silently skipping it', () => {
    const s = sink();
    assert.equal(boc.main(['--sync-issue'], s.io), 2);
    assert.match(s.out.stderr, /asynchronous/);
  });
});
