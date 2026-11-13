'use strict';
/**
 * ADMIN PRIMITIVES — first-wave PR #2 (docs/admin-audit/05-synthesis.md §3,
 * §6 proof 2). Pure logic, run for real:
 *
 *   1. classifyRead / adminFetch — 200 → ok; 503 "not configured" and
 *      `{checked:false}` → cannot tell; 500, network, timeout → failed.
 *   2. formatRelative — the one relative-time definition.
 *   3. truncateMiddle, the mark table, worstMark.
 *   4. <Panel> server-rendered in each state: a failure never renders the
 *      data slot, a zero, "healthy" or an empty body.
 *   5. One definition: the nine local relative-time formatters, the six
 *      copy buttons and the three Stat copies are gone, and stay gone.
 *
 * TS/TSX is transpiled with the vendored `typescript` (same harness idea as
 * tests/admin-honest-states.test.js), so nothing here depends on Node's
 * type stripping and nothing skips.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const APP = path.join(WEB, 'app');
const ADMIN = path.join(APP, 'admin');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const read = (p) => fs.readFileSync(p, 'utf8');

// ─── harness: require .ts/.tsx through the TypeScript transpiler ────────────
const saved = {};
function installTsLoader() {
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(read(filename), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2020,
          esModuleInterop: true,
          jsx: ts.JsxEmit.ReactJSX,
        },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
}
function removeTsLoader() {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
}
installTsLoader();
const fetchLib = require(path.join(APP, 'lib', 'admin-fetch.ts'));
const marks = require(path.join(ADMIN, '_ui', 'marks.ts'));
const { formatRelative, toEpochMs, absoluteTime } = require(path.join(APP, 'lib', 'relative-time.js'));
const { truncateMiddle } = require(path.join(APP, 'lib', 'truncate-middle.js'));

const AT = Date.UTC(2026, 9, 8, 9, 38, 0);
const req = { endpoint: '/api/admin/x', at: AT };
const classify = (raw) => fetchLib.classifyRead(raw, req);

// ─── 1. the three read states ───────────────────────────────────────────────

describe('1. classifyRead — every response lands in exactly one state', () => {
  it('200 with data → ok, data passed through', () => {
    const r = classify({ status: 200, body: { scans: 3 } });
    assert.equal(r.state, 'ok');
    assert.deepEqual(r.data, { scans: 3 });
    assert.equal(r.meta.status, 200);
    assert.equal(r.meta.method, 'GET');
  });

  it('200 with an empty list is still ok (VerifiedEmpty decides, not the fetch)', () => {
    assert.equal(classify({ status: 200, body: [] }).state, 'ok');
  });

  it('503 "not configured" → cannot tell, with the server\'s reason', () => {
    for (const body of [
      { error: 'database not configured' },
      { ok: false, error: 'Database not configured' },
      { ok: false, notChecked: true, error: 'ledger unreadable' },
      { error: 'DATABASE_URL is unset' },
    ]) {
      const r = classify({ status: 503, body });
      assert.equal(r.state, 'cannot-tell', JSON.stringify(body));
      assert.ok(r.reason.length > 0);
    }
  });

  it('2xx `{checked:false}` / `{notChecked:true}` → cannot tell, never ok', () => {
    const a = classify({ status: 200, body: { checked: false, reason: 'deployed commit unknown' } });
    assert.equal(a.state, 'cannot-tell');
    assert.equal(a.reason, 'deployed commit unknown');
    assert.equal(classify({ status: 200, body: { notChecked: true } }).state, 'cannot-tell');
  });

  it('a 503 that is a broken store (not "not configured") → failed', () => {
    const r = classify({ status: 503, body: { error: 'store_unavailable', reason: 'database_error' } });
    assert.equal(r.state, 'failed');
    assert.equal(r.kind, 'http');
  });

  it('500 → failed with the server\'s words, status and request id', () => {
    const r = classify({ status: 500, body: { error: 'relation "scans" does not exist' }, requestIdHeader: 'req_8f2a' });
    assert.equal(r.state, 'failed');
    assert.equal(r.kind, 'http');
    assert.equal(r.message, 'relation "scans" does not exist');
    assert.equal(r.meta.requestId, 'req_8f2a');
    assert.equal(fetchLib.readLine(r.meta), 'GET /api/admin/x → 500 · request id req_8f2a');
  });

  it('500 with no body still fails, and says no request id came back', () => {
    const r = classify({ status: 500, body: undefined });
    assert.equal(r.state, 'failed');
    assert.equal(r.message, 'HTTP 500');
    assert.equal(fetchLib.readLine(r.meta), 'GET /api/admin/x → 500 · no request id returned');
  });

  it('401 / 403 → failed "unauthorized" (a sign-in link, never an empty panel)', () => {
    assert.equal(classify({ status: 401, body: { error: 'unauthorized' } }).kind, 'unauthorized');
    const f = classify({ status: 403, body: { error: 'cross_origin' } });
    assert.equal(f.kind, 'unauthorized');
    assert.match(f.message, /cross_origin/);
  });

  it('2xx that is not JSON, or says ok:false → failed, never ok', () => {
    assert.equal(classify({ status: 200, body: undefined, unparseable: true }).kind, 'unreadable');
    const r = classify({ status: 200, body: { ok: false, error: 'tick failed' } });
    assert.equal(r.state, 'failed');
    assert.equal(r.message, 'tick failed');
  });

  it('request id from the body when the header is absent', () => {
    assert.equal(classify({ status: 500, body: { requestId: 'r1' } }).meta.requestId, 'r1');
    assert.equal(classify({ status: 500, body: { request_id: 'r2' } }).meta.requestId, 'r2');
  });

  it('transport failures: timeout and network', () => {
    const t = fetchLib.failedTransport('timeout', { ...req, timeoutMs: 10_000 });
    assert.equal(t.state, 'failed');
    assert.equal(t.message, 'No answer within 10 s');
    assert.equal(t.meta.status, null);
    assert.equal(fetchLib.readLine(t.meta), 'GET /api/admin/x → no response · no request id returned');
    assert.match(fetchLib.failedTransport('network', req, 'ECONNREFUSED').message, /Network error — ECONNREFUSED/);
  });
});

describe('1b. adminFetch over a stubbed fetch', () => {
  let realFetch;
  before(() => { realFetch = global.fetch; });
  after(() => { global.fetch = realFetch; });
  const respond = (status, text, headers = {}) => async () => new Response(text, { status, headers });

  it('200 → ok; 500 → failed; 503 not configured → cannot tell', async () => {
    global.fetch = respond(200, '{"n":1}');
    assert.equal((await fetchLib.adminFetch('/api/admin/a')).state, 'ok');
    global.fetch = respond(500, '{"error":"boom"}', { 'x-request-id': 'req_1' });
    const f = await fetchLib.adminFetch('/api/admin/a');
    assert.equal(f.state, 'failed');
    assert.equal(f.meta.requestId, 'req_1');
    global.fetch = respond(503, '{"error":"database not configured"}');
    assert.equal((await fetchLib.adminFetch('/api/admin/a')).state, 'cannot-tell');
  });

  it('HTML error page with 200 → failed (unreadable), not ok', async () => {
    global.fetch = respond(200, '<html>proxy error</html>');
    assert.equal((await fetchLib.adminFetch('/api/admin/a')).kind, 'unreadable');
  });

  it('a thrown fetch → failed network', async () => {
    global.fetch = async () => { throw new TypeError('Failed to fetch'); };
    const r = await fetchLib.adminFetch('/api/admin/a');
    assert.equal(r.state, 'failed');
    assert.equal(r.kind, 'network');
  });

  it('no answer within the timeout → failed timeout (fetch aborted)', async () => {
    let aborted = false;
    global.fetch = (_url, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => { aborted = true; rej(new DOMException('aborted', 'AbortError')); });
    });
    const r = await fetchLib.adminFetch('/api/admin/a', { timeoutMs: 30 });
    assert.equal(r.state, 'failed');
    assert.equal(r.kind, 'timeout');
    assert.ok(aborted, 'the request itself was aborted, not left running');
  });

  it('the caller aborting resolves to null (nothing to judge)', async () => {
    global.fetch = (_url, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')));
    });
    const c = new AbortController();
    const p = fetchLib.adminFetch('/api/admin/a', { signal: c.signal });
    c.abort();
    assert.equal(await p, null);
  });

  it('the default timeout is 10 s', () => {
    assert.equal(fetchLib.ADMIN_READ_TIMEOUT_MS, 10_000);
  });
});

// ─── 2. relative time ───────────────────────────────────────────────────────

describe('2. formatRelative — one relative-time definition', () => {
  const now = AT;
  const cases = [
    [now, 'just now'],
    [now - 4_999, 'just now'],
    [now - 5_000, '5s ago'],
    [now - 59_999, '59s ago'],
    [now - 60_000, '1m ago'],
    [now - 59 * 60_000, '59m ago'],
    [now - 3600_000, '1h ago'],
    [now - 47 * 3600_000, '47h ago'],
    [now - 48 * 3600_000, '2d ago'],
    [now - 364 * 86400_000, '364d ago'],
    [now - 800 * 86400_000, '2y ago'],
    [now + 30_000, 'just now'],
    [now + 5 * 60_000, 'in 5m'],
  ];
  for (const [then, want] of cases) {
    it(`${now - then} ms → "${want}"`, () => assert.equal(formatRelative(then, now), want));
  }

  it('floors — a reading is never younger than it says (119 s is 1m, not 2m)', () => {
    assert.equal(formatRelative(now - 119_000, now), '1m ago');
  });

  it('accepts ISO, epoch ms, epoch seconds and Date', () => {
    const iso = new Date(now - 3 * 60_000).toISOString();
    assert.equal(formatRelative(iso, now), '3m ago');
    assert.equal(formatRelative(new Date(now - 3 * 60_000), now), '3m ago');
    assert.equal(formatRelative(Math.floor((now - 3 * 60_000) / 1000), now), '3m ago');
  });

  it('not a time → null (the caller names what is unknown), never "just now"', () => {
    for (const v of [null, undefined, '', 'yesterday-ish', NaN, 0, -5]) assert.equal(formatRelative(v, now), null, String(v));
    assert.equal(toEpochMs('nope'), null);
    assert.equal(absoluteTime(null), null);
    assert.equal(absoluteTime(AT), '2026-10-08 09:38 UTC');
  });
});

// ─── 3. ids and marks ───────────────────────────────────────────────────────

describe('3. truncateMiddle and the mark table', () => {
  it('cuts in the middle, keeps both ends, never lengthens', () => {
    assert.equal(truncateMiddle('4f1e9c2e0b7a1d9c5e61', 12), '4f1e9c…c5e61');
    assert.equal(truncateMiddle('4f1e9c2', 12), '4f1e9c2');
    assert.equal(truncateMiddle('abcdefghij', 2), 'ab…ij', 'minimum of 5 visible');
    assert.equal([...truncateMiddle('x'.repeat(40), 14)].length, 14);
  });

  it('the §2 mark table: shapes, inks, weights; pass is the only accent', () => {
    assert.deepEqual([...marks.MARK_KINDS], ['blocker', 'high', 'medium', 'low', 'pass', 'notrun', 'failed']);
    const glyphs = Object.fromEntries(marks.MARK_KINDS.map((k) => [k, marks.MARKS[k].glyph]));
    assert.deepEqual(glyphs, { blocker: '■', high: '◆', medium: '◐', low: '○', pass: '●', notrun: '◌', failed: '▍' });
    assert.deepEqual(marks.MARK_KINDS.filter((k) => marks.MARKS[k].ink === 'accent'), ['pass']);
    assert.deepEqual(marks.MARK_KINDS.filter((k) => marks.MARKS[k].ink === 'ink-3'), ['low', 'notrun']);
    assert.equal(marks.MARKS.blocker.weight, 600);
    assert.equal(marks.MARKS.high.weight, 400);
  });

  it('worstMark ranks blocker, then a failed read, then high … pass last', () => {
    assert.equal(marks.worstMark(['pass', 'low', 'medium']), 'medium');
    assert.equal(marks.worstMark(['high', 'failed']), 'failed');
    assert.equal(marks.worstMark(['failed', 'blocker']), 'blocker');
    assert.equal(marks.worstMark([]), null);
    assert.equal(marks.isMarkKind('critical'), false);
  });
});

// ─── 4. <Panel> rendered ────────────────────────────────────────────────────

describe('4. <Panel> renders each state honestly (server render)', () => {
  let React, render, Panel, Stat;
  before(() => {
    React = require(path.join(WEB, 'node_modules', 'react'));
    ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js')));
    ({ Panel } = require(path.join(ADMIN, '_ui', 'Panel.tsx')));
    ({ Stat } = require(path.join(ADMIN, '_ui', 'Stat.tsx')));
  });
  after(removeTsLoader);

  const view = (current, extra = {}) => ({ current, lastOk: null, loadingSince: null, attempts: 1, notOkSince: null, retry: () => {}, ...extra });
  const panel = (v, props = {}) =>
    render(React.createElement(Panel, { title: 'Scans', view: v, ...props }, (d) => React.createElement('p', { 'data-slot': 'data' }, `count ${d.count}`)));

  it('ok → the data, "Read …" in the header', () => {
    const html = panel(view(classify({ status: 200, body: { count: 7 } })));
    assert.match(html, /data-state="ok"/);
    assert.match(html, /count 7/);
    assert.match(html, /Read /);
  });

  it('ok + empty → "None. Verified: GET … → 200, 0 rows", not the data slot', () => {
    const html = panel(view(classify({ status: 200, body: { count: 0 } })), { isEmpty: (d) => d.count === 0 });
    assert.match(html, /None/);
    assert.match(html, /Verified: GET \/api\/admin\/x → 200, 0 rows/);
    assert.doesNotMatch(html, /data-slot/);
  });

  it('failed → what, consequence, endpoint line, Retry; never the data slot or a zero', () => {
    const html = panel(view(classify({ status: 500, body: { error: 'boom' }, requestIdHeader: 'req_9' })), { what: 'the scans table' });
    assert.match(html, /data-state="failed"/);
    assert.match(html, /Failed — the scans table/);
    assert.match(html, /No number is shown because none was read/);
    assert.match(html, /GET \/api\/admin\/x → 500 · request id req_9/);
    assert.match(html, />Retry</);
    assert.doesNotMatch(html, /data-slot|count 0|Healthy|No issues/i);
  });

  it('failed 401 → a Sign in link', () => {
    assert.match(panel(view(classify({ status: 401, body: {} }))), /href="\/admin"[^>]*>Sign in</);
  });

  it('cannot tell → dashed state with the reason and the endpoint, no data', () => {
    const html = panel(view(classify({ status: 503, body: { error: 'database not configured' } })));
    assert.match(html, /data-state="cannot-tell"/);
    assert.match(html, /Cannot tell — database not configured/);
    assert.match(html, /GET \/api\/admin\/x → 503/);
    assert.doesNotMatch(html, /data-slot/);
  });

  it('failed with a last ok read → the failure first, then the old data labelled as last known', () => {
    const lastOk = fetchLib.classifyRead({ status: 200, body: { count: 4 } }, { endpoint: '/api/admin/x', at: AT - 240_000 });
    const html = panel(view(classify({ status: 502, body: {} }), { lastOk }));
    assert.ok(html.indexOf('Failed —') < html.indexOf('count 4'));
    assert.match(html, /Last good read .* shown for reference, not current/);
  });

  it('loading → aria-busy, no data and no zero', () => {
    const html = panel(view(null, { loadingSince: AT }));
    assert.match(html, /data-state="loading"/);
    assert.match(html, /aria-busy="true"/);
    assert.doesNotMatch(html, /data-slot|count/);
  });

  it('a Stat cell that failed or cannot tell never shows its value', () => {
    for (const state of ['failed', 'cannot-tell']) {
      const html = render(React.createElement(Stat, { label: 'Billing', value: '0', state }));
      assert.doesNotMatch(html, />0</, state);
      assert.match(html, state === 'failed' ? /Failed/ : /Cannot tell/);
    }
    assert.match(render(React.createElement(Stat, { label: 'Scans', value: '84' })), />84</);
  });
});

// ─── 5. one definition ──────────────────────────────────────────────────────

function adminSources() {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tsx?|js)$/.test(e.name)) out.push(p);
    }
  };
  walk(ADMIN);
  return out.map((p) => ({ rel: path.relative(ADMIN, p).split(path.sep).join('/'), src: read(p) }));
}
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"'`])\/\/[^\n]*/g, '$1');

describe('5. one definition per primitive under website/app/admin', () => {
  const files = adminSources();

  it('no local relative-time formatter ("${n}m ago" templates live only in lib/relative-time.js)', () => {
    const offenders = files
      .filter((f) => /\$\{[^}]+\}\s?(?:s|m|h|d|min|hr) ago/.test(code(f.src)))
      .map((f) => f.rel);
    assert.deepEqual(offenders, []);
  });

  it('the nine removed formatters do not come back', () => {
    const names = /function (relTime|timeAgo|fmtLastSeen|secondsAgo|formatRelative|formatAge)\(/;
    const offenders = files.filter((f) => names.test(code(f.src)) && f.rel !== 'BuildStatusBar.tsx').map((f) => f.rel);
    assert.deepEqual(offenders, []);
    // BuildStatusBar keeps a formatAge(seconds, now) adapter — it must delegate, not format.
    const bar = code(read(path.join(ADMIN, 'BuildStatusBar.tsx')));
    assert.match(bar, /formatRelative\(now - seconds \* 1000, now\)/);
    assert.doesNotMatch(bar, /ago`/);
  });

  it('no direct clipboard writes outside lib/clipboard.ts (secrets reveal keeps its audited path)', () => {
    const ALLOW = new Set(['secrets/RevealDialog.tsx']);
    const offenders = files.filter((f) => /navigator\.clipboard/.test(code(f.src)) && !ALLOW.has(f.rel)).map((f) => f.rel);
    assert.deepEqual(offenders, []);
  });

  it('no local Stat / StatCard component outside _ui', () => {
    const offenders = files
      .filter((f) => !f.rel.startsWith('_ui/') && /function (Stat|StatCard)\s*\(/.test(code(f.src)))
      .map((f) => f.rel);
    assert.deepEqual(offenders, []);
  });

  it('_ui primitives carry no colour literal and no warm utility', () => {
    const ui = files.filter((f) => f.rel.startsWith('_ui/'));
    assert.ok(ui.length >= 8, 'the _ui primitives exist');
    for (const f of ui) {
      assert.doesNotMatch(f.src, /#[0-9a-f]{3,8}\b|rgba?\(/i, `${f.rel} colour literal`);
      assert.doesNotMatch(f.src, /\b(?:text|bg|border)-(?:red|orange|amber|yellow|rose|emerald|green)-/, `${f.rel} hue utility`);
    }
    const css = read(path.join(ADMIN, '_ui', 'primitives.css'));
    assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ''), /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, 'primitives.css uses tokens only');
  });

  it('the layout mounts the mark sprite once and loads the primitives stylesheet', () => {
    const layout = read(path.join(ADMIN, 'layout.tsx'));
    assert.equal((layout.match(/<MarkSprite \/>/g) || []).length, 1);
    assert.match(layout, /import "\.\/_ui\/primitives\.css";/);
  });

  it('/admin/primitives is server-gated by the shared admin helper', () => {
    const page = code(read(path.join(ADMIN, 'primitives', 'page.tsx')));
    assert.match(page, /getAdminLoginFromCookiesAsync\(await cookies\(\)\)/);
    assert.match(page, /if \(!adminLogin\)/);
  });
});
