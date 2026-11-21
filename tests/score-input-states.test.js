'use strict';
/**
 * /score input handling (2026-11-21 bug hunt, follow-ups from the review of
 * PR 9769): a Merjax URL used to resolve to /score/owner/repo and answer for
 * the GitHub repository of that name; the field and /api/score had no length
 * cap; /api/score stripped bad characters instead of refusing them (`a/b`
 * became `ab`); a failed lookup was shown as "No scans found".
 * Every rule below pairs the real rejected input with the accepted one beside it.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const P = require('../website/app/score/parse-repo.js');
const { classifyRepoInput: classify } = P;

const ACCEPT = [
  ['expressjs/express', 'github.com', 'expressjs', 'express'],
  ['  https://github.com/Foo/Bar  ', 'github.com', 'Foo', 'Bar'],
  ['HTTPS://GITHUB.COM/foo/bar', 'github.com', 'foo', 'bar'],
  ['https://github.com/foo/bar.git', 'github.com', 'foo', 'bar'],
  ['https://github.com/foo/bar/', 'github.com', 'foo', 'bar'],
  ['https://github.com/foo/bar/tree/main/src', 'github.com', 'foo', 'bar'],
  ['https://github.com/foo/bar/pull/12?x=1#y', 'github.com', 'foo', 'bar'],
  ['github.com/foo/bar', 'github.com', 'foo', 'bar'],
  ['git@github.com:a-b/c_d.git', 'github.com', 'a-b', 'c_d'],
  ['https://merjax.com/ccantynz/gatetest/pull/3', 'merjax.com', 'ccantynz', 'gatetest'],
  ['https://MERJAX.com/ccantynz/gatetest', 'merjax.com', 'ccantynz', 'gatetest'],
  ['https://gluecron.com/a/b', 'merjax.com', 'a', 'b'],
];
const REJECT = [
  ['', 'empty'], ['   ', 'empty'],
  ['https://gitlab.com/a/b', 'unsupported_host'],
  ['https://bitbucket.org/a/b', 'unsupported_host'],
  ['gitlab.com/a/b', 'unsupported_host'],
  ['https://github.com.evil.example/a/b', 'unsupported_host'],
  ['https://github.com:8080/a/b', 'unsupported_host'],
  ['express', 'no_repo'], ['https://github.com/a', 'no_repo'], ['https://github.com/orgs/x', 'no_repo'],
  ['https://github.com/a/b/not-a-repo-page', 'extra_path'],
  ['https://user:hunter2@github.com/a/b', 'credentials'],
  ['https://evil.example@github.com/a/b', 'credentials'],
  ['http://user:pw@127.0.0.1/a/b', 'credentials'],
  ['javascript:alert(1)', 'scheme'], ['data:text/html,<b>x</b>', 'scheme'], ['file:///etc/passwd', 'scheme'], ['ftp://github.com/a/b', 'scheme'],
  ['http://127.0.0.1/a/b', 'internal_host'], ['http://localhost/a/b', 'internal_host'], ['http://169.254.169.254/a/b', 'internal_host'],
  ['http://10.0.0.1/a/b', 'internal_host'], ['http://[::1]/a/b', 'internal_host'], ['http://0x7f000001/a/b', 'internal_host'],
  ['http://box.internal/a/b', 'internal_host'], ['http://intranet/a/b', 'internal_host'],
  ['a/b c', 'hidden_chars'], ['a/b​', 'hidden_chars'], ['a‮/b', 'hidden_chars'], ['a/b\u0000', 'hidden_chars'],
  ['../x', 'bad_name'], ['a/..', 'bad_name'], ['a/b<script>', 'bad_name'],
  ['a'.repeat(40) + '/b', 'bad_name'], ['a/' + 'b'.repeat(101), 'bad_name'],
  ['x'.repeat(P.MAX_INPUT_LENGTH + 1), 'too_long'],
];

describe('shared parser: accepted forms resolve to host + owner + repo', () => {
  for (const [input, host, owner, repo] of ACCEPT) {
    it(JSON.stringify(input), () => {
      const r = classify(input);
      assert.strictEqual(r.ok, true);
      assert.deepStrictEqual([r.host, r.owner, r.repo], [host, owner, repo]);
      assert.strictEqual(r.href, host === 'github.com' ? r.path : `${r.path}?host=${host}`);
    });
  }
  it('a Merjax link is never mapped to a GitHub path (the review finding)', () => {
    assert.match(classify('https://merjax.com/a/b').href, /\?host=merjax\.com$/);
    assert.ok(!/host=/.test(classify('https://github.com/a/b').href));
  });
  it('the legacy parseRepo still returns the path, and null for rejects', () => {
    assert.strictEqual(P.parseRepo('https://merjax.com/ccantynz/gatetest/pull/3?x=1#y').path, '/score/ccantynz/gatetest');
    assert.strictEqual(P.parseRepo('https://gitlab.com/a/b'), null);
  });
});

describe('shared parser: rejects, each for its own reason, with no network', () => {
  const realFetch = global.fetch;
  let calls;
  it('setup: spy on fetch', () => { calls = 0; global.fetch = () => { calls += 1; throw new Error('network'); }; });
  for (const [input, reason] of REJECT) {
    it(`${JSON.stringify(input.slice(0, 50))} -> ${reason}`, () => {
      const r = classify(input);
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.reason, reason);
      assert.ok(P.REASON_TEXT[reason], 'every reason has customer text');
    });
  }
  it('control: surrounding whitespace is trimmed, hidden characters inside are not', () => {
    assert.strictEqual(classify('a/b\n').ok, true);
    assert.strictEqual(classify('a/b​').ok, false);
  });
  it('a credential is never echoed back in the result or the text', () => {
    const r = classify('https://user:hunter2@github.com/a/b');
    assert.ok(!JSON.stringify(r).includes('hunter2'));
    for (const t of Object.values(P.REASON_TEXT)) assert.ok(!/hunter2|user:/.test(t));
  });
  it('the cap boundary: exactly MAX is not too long, one over is', () => {
    const at = 'a/' + 'b'.repeat(P.MAX_INPUT_LENGTH - 2);
    assert.notStrictEqual(classify(at).reason, 'too_long');
    assert.strictEqual(classify(at + 'b').reason, 'too_long');
  });
  it('no fetch was made for any input above; teardown', () => { assert.strictEqual(calls, 0); global.fetch = realFetch; });
});

describe('supported hosts are the hosts the score backend answers for', () => {
  const { SCAN_HOSTS, canonicalScanHost } = require('../website/app/lib/scan-history-store.js');
  it('every parser host maps onto a SCAN_HOSTS entry, and every SCAN_HOSTS entry is reachable', () => {
    const mapped = new Set(Object.values(P.SUPPORTED_HOSTS).map(canonicalScanHost));
    assert.deepStrictEqual([...mapped].sort(), [...SCAN_HOSTS].sort());
    assert.strictEqual(P.supportedHost('GitHub.com'), 'github.com');
    assert.strictEqual(P.supportedHost('gitlab.com'), null);
  });
});

describe('/api/score route: 400 before any work', () => {
  function load(opts = {}) {
    const store = require('../website/app/lib/scan-history-store.js');
    const seen = { sql: 0, lookups: 0 };
    class Resp { constructor(body, init) { this.body = body; this.status = (init && init.status) || 200; } static json(b, init) { return new Resp(JSON.stringify(b), init); } }
    const mod = loadTsRoute('app/api/score/route.ts', {
      'next/server': { NextResponse: Resp, NextRequest: class {} },
      '@/app/lib/db-driver.js': { createSql: () => { seen.sql += 1; return () => []; } },
      '@/app/lib/scan-history-store': {
        SCAN_HOSTS: store.SCAN_HOSTS, canonicalScanHost: store.canonicalScanHost, countModuleStatuses: () => ({ passed: 1 }),
        getLatestScanForRepo: async () => { seen.lookups += 1; if (opts.throws) throw new Error('db down'); return opts.row || null; },
      },
    });
    return { GET: mod.GET, seen };
  }
  const call = (GET, qs) => GET({ url: `https://example.test/api/score?${qs}` });
  const realFetch = global.fetch;
  const saved = process.env.DATABASE_URL;
  it('setup', () => { process.env.DATABASE_URL = 'postgres://x'; global.fetch = () => { throw new Error('route must not fetch'); }; });

  const BAD = [
    ['owner=a%2Fb&repo=c', 'slash in owner (used to be stripped to "ab")'],
    ['owner=a&repo=b%20c', 'space'], ['owner=..&repo=x', 'dots only'],
    [`owner=${'a'.repeat(40)}&repo=b`, 'owner over 39'], [`owner=a&repo=${'b'.repeat(101)}`, 'repo over 100'],
    ['owner=a%E2%80%AE&repo=b', 'bidi'], ['owner=127.0.0.1%3A80%2F&repo=b', 'host-ish owner'],
    ['owner=a&repo=b&host=gitlab.com', 'unsupported host'], ['owner=a&repo=b&host=localhost', 'internal host'],
    ['owner=a&repo=b&host=GitHub.com', 'host is exact, not folded'],
  ];
  for (const [qs, why] of BAD) {
    it(`400, no database, no fetch: ${why}`, async () => {
      const { GET, seen } = load();
      for (const extra of ['', '&format=badge']) {
        const r = await call(GET, qs + extra);
        assert.strictEqual(r.status, 400);
      }
      assert.deepStrictEqual(seen, { sql: 0, lookups: 0 });
    });
  }
  it('control: the valid forms reach the lookup', async () => {
    for (const qs of ['owner=a&repo=b', `owner=${'a'.repeat(39)}&repo=${'b'.repeat(100)}`, 'owner=a&repo=b&host=merjax.com', 'owner=a&repo=b&host=gluecron.com']) {
      const { GET, seen } = load();
      const r = await call(GET, qs);
      assert.strictEqual(r.status, 200, qs);
      assert.strictEqual(seen.lookups, 1);
    }
  });
  it('a lookup that throws, or no database, is 503, never "no scans" and never a grade', async () => {
    const { GET } = load({ throws: true });
    for (const f of ['', '&format=badge']) assert.strictEqual((await call(GET, `owner=a&repo=b${f}`)).status, 503);
    delete process.env.DATABASE_URL;
    assert.strictEqual((await call(load().GET, 'owner=a&repo=b')).status, 503);
    process.env.DATABASE_URL = 'postgres://x';
    const none = await call(load().GET, 'owner=a&repo=b');
    assert.strictEqual(none.status, 200);
    assert.match(none.body, /No scans found/);
  });
  it('a Merjax repository gets a Merjax badge and page link, not the GitHub ones', async () => {
    const row = { tier: 'quick', total_issues: 0, total_modules: 4, module_summary: [], scannedAt: new Date().toISOString() };
    const m = JSON.parse((await call(load({ row }).GET, 'owner=a&repo=b&host=merjax.com')).body);
    assert.match(m.badge, /host=merjax\.com/);
    assert.match(m.readme, /\/score\/a\/b\?host=merjax\.com/);
    const g = JSON.parse((await call(load({ row }).GET, 'owner=a&repo=b')).body);
    assert.ok(!/host=/.test(g.badge) && !/host=/.test(g.readme));
  });
  it('the route makes no outbound request of its own', () => {
    assert.ok(!/\bfetch\(|https?\.request\(/.test(read('website/app/api/score/route.ts')));
  });
  it('teardown', () => { global.fetch = realFetch; if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; });
});

describe('form and page: every state is designed and true', () => {
  const form = read('website/app/score/ScoreForm.tsx');
  const page = read('website/app/score/[owner]/[repo]/page.tsx');
  it('the field is capped, keeps the text, is described by the hint and the error, and Enter submits (a form)', () => {
    assert.match(form, /maxLength=\{repoInput\.MAX_INPUT_LENGTH\}/);
    assert.match(form, /<form onSubmit=\{submit\}/);
    assert.match(form, /aria-describedby=\{reason \? "score-repo-error score-repo-hint"/);
    assert.match(form, /role="alert"/);
    assert.ok(!/setValue\(""\)/.test(form), 'an error never clears the field');
    assert.match(form, /disabled=\{pending\}/);
  });
  it('an over-long paste is refused with the reason, not cut', () => assert.match(form, /onPaste=\{paste\}[\s\S]*fail\("too_long"\)|fail\("too_long"\)[\s\S]*onPaste=\{paste\}/));
  it('the form sends the host through href, and the form classifies before routing', () => {
    assert.match(form, /router\.push\(r\.href\)/);
    assert.match(form, /classifyRepoInput\(value\)/);
  });
  it('the result page validates name and host before it fetches, bounds the fetch, and tells down from none', () => {
    assert.ok(page.indexOf('validName(owner, repo)') < page.indexOf('await fetchScore('));
    assert.match(page, /nameOk && host/);
    assert.match(page, /AbortSignal\.timeout\(/);
    assert.match(page, /if \(!res\.ok\) return down/);
    for (const s of ['Could not check just now', 'That is not a repository address', 'That host is not supported', 'hasn&apos;t been scanned yet']) assert.ok(page.includes(s), s);
    assert.ok(!/private/i.test(page.replace(/\/\*[\s\S]*?\*\//g, '')), 'the no-scan text must not say or hint whether a repository is private');
  });
  it('long names wrap instead of overflowing', () => assert.ok((page.match(/\[overflow-wrap:anywhere\]/g) || []).length >= 3));
  it('the unavailable text never carries a grade or a zero', () => {
    const s = page.slice(page.indexOf('state === "unavailable"'), page.indexOf(') : hasScore'));
    assert.ok(!/score\}|0\/100|grade/.test(s));
  });
});
