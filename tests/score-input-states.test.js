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
  ['https://www.github.com/a/b', 'github.com', 'a', 'b'],
  ['https://merjax.com/' + 'o'.repeat(60) + '/' + 'r'.repeat(101), 'merjax.com', 'o'.repeat(60), 'r'.repeat(101)],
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
  ['https://github.com/o/r.', 'bad_name'], ['github.com/o', 'no_repo'], ['https://merjax.com/' + 'a'.repeat(256) + '/b', 'bad_name'],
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
    class Resp { constructor(body, init) { this.body = body; this.status = (init && init.status) || 200; this.headers = (init && init.headers) || {}; } static json(b, init) { return new Resp(JSON.stringify(b), init); } }
    const storeMock = {
      SCAN_HOSTS: store.SCAN_HOSTS, canonicalScanHost: store.canonicalScanHost, countModuleStatuses: () => ({ passed: 1 }), completenessOfStoredModules: store.completenessOfStoredModules,
      getLatestScanForRepo: async () => { seen.lookups += 1; if (opts.throws) throw new Error('db down'); return opts.row || null; },
    };
    const lib = loadTsRoute('app/lib/public-score.ts', { '@/app/lib/db-driver.js': { createSql: () => { seen.sql += 1; return () => []; } }, '@/app/lib/scan-history-store': storeMock });
    const mod = loadTsRoute('app/api/score/route.ts', {
      'next/server': { NextResponse: Resp, NextRequest: class {} },
      '@/app/lib/public-score': lib,
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/scan-history-store': storeMock,
    });
    return { GET: mod.GET, seen };
  }
  const call = (GET, qs) => GET({ url: `https://example.test/api/score?${qs}` });
  const realFetch = global.fetch;
  const saved = process.env.DATABASE_URL;
  it('setup', () => { process.env.DATABASE_URL = 'postgres://x'; global.fetch = () => { throw new Error('route must not fetch'); }; });

  const BAD = [
    ['owner=a%2Fb&repo=c', 'slash in owner (used to be stripped to "ab")'],
    ['owner=a&repo=b%20c', 'space'],
    [`owner=${'a'.repeat(40)}&repo=b`, 'owner over 39'], [`owner=a&repo=${'b'.repeat(101)}`, 'repo over 100'],
    ['owner=a%E2%80%AE&repo=b', 'bidi'], ['owner=127.0.0.1%3A80%2F&repo=b', 'host-ish owner'],
    ['owner=a&repo=b&host=gitlab.com', 'unsupported host'], ['owner=a&repo=b&host=localhost', 'internal host'],
    ['owner=a&repo=b&host=GitHub.com', 'host is exact, not folded'],
    [`owner=${'a'.repeat(256)}&repo=b&host=merjax.com`, 'Merjax abuse bound 255'],
  ];
  for (const [qs, why] of BAD) {
    it(`400, no database, no fetch: ${why}`, async () => {
      const { GET, seen } = load();
      assert.strictEqual((await call(GET, qs)).status, 400);
      const b = await call(GET, qs + '&format=badge');
      assert.strictEqual(b.status, 200, 'a badge refusal is still an image');
      assert.strictEqual(b.headers['Content-Type'], 'image/svg+xml');
      assert.strictEqual(b.headers['X-Score-Status'], 'invalid');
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
    assert.strictEqual((await call(GET, 'owner=a&repo=b')).status, 503);
    const ub = await call(GET, 'owner=a&repo=b&format=badge');
    assert.deepStrictEqual([ub.status, ub.headers['Content-Type'], ub.headers['X-Score-Status']], [200, 'image/svg+xml', 'unavailable']);
    assert.ok(!/GateTest [A-F] |\/100/.test(ub.body), 'never a grade or a score');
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
    assert.match(m.readme, /\/score\/a\/b\?ref=badge&host=merjax\.com/);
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
    assert.match(form, /<form onSubmit=\{submit\}/);
    assert.match(form, /aria-describedby=\{reason \? "score-repo-error score-repo-hint"/);
    assert.match(form, /role="alert"/);
    assert.ok(!/setValue\(""\)/.test(form), 'an error never clears the field');
    assert.match(form, /disabled=\{pending\}/);
  });
  it('the field allows one character over the cap, so an over-long paste reads as too long and is never cut to a valid-looking string', () => {
    assert.match(form, /maxLength=\{repoInput\.FIELD_MAX_LENGTH\}/);
    assert.strictEqual(P.FIELD_MAX_LENGTH, P.MAX_INPUT_LENGTH + 1);
    assert.strictEqual(classify('a/b'.padEnd(P.FIELD_MAX_LENGTH, 'x')).reason, 'too_long');
  });
  it('the form sends the host through href, and the form classifies before routing', () => {
    assert.match(form, /router\.push\(r\.href\)/);
    assert.match(form, /classifyRepoInput\(value\)/);
  });
  it('the result page validates name and host before it fetches, bounds the fetch, and tells down from none', () => {
    assert.ok(page.indexOf('validName(owner, repo, host)') < page.indexOf('await fetchScore(owner, repo, host === "github.com"'));
    assert.match(page, /if \(!validName\(owner, repo, host \|\| "github\.com"\)\) notFound\(\);/);
    assert.ok(page.indexOf('notFound();') < page.lastIndexOf('await fetchScore(owner, repo, host === "github.com"'), 'a refused name is a 404 before any lookup');
    assert.doesNotMatch(page, /fetch\(/, 'the page reads the store, never its own public URL');
    assert.match(page, /catch \{\s*return down;/);
    for (const s of ['Could not check just now', 'That host is not supported', 'There is no public score for']) assert.ok(page.includes(s), s);
    // The no-scan text is one generic policy sentence, identical for a private, an unknown and a never-scanned repository
    // (main's private-repos-private wording): it may state the rule, never anything that depends on this repository.
    const privLines = page.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => /private/i.test(l));
    assert.strictEqual(privLines.length, 1, 'one generic sentence mentions private, nothing else');
    assert.match(privLines[0], /Scores are shown only for public repositories that GateTest has scanned; a private repository&apos;s results are never shown here\./);
  });
  it('long names wrap instead of overflowing', () => assert.ok((page.match(/\[overflow-wrap:anywhere\]/g) || []).length >= 3));
  it('the unavailable text never carries a grade or a zero', () => {
    const s = page.slice(page.indexOf('state === "unavailable"'), page.indexOf(') : hasScore'));
    assert.ok(!/score\}|0\/100|grade/.test(s));
  });
});

describe('page: unavailable is not indexed, links keep the repository and the host', () => {
  const page = read('website/app/score/[owner]/[repo]/page.tsx');
  it('the lookup-down page is noindex, from the same cached lookup the page uses', () => {
    assert.match(page, /const fetchScore = cache\(/);
    assert.match(page, /\.unavailable\) return \{ robots: \{ index: false/);
  });
  it('the old ?repo=owner/repo and #pricing links are gone; the playground does read ?repo=', () => {
    assert.ok(!/SITE_URL\}\?repo=|SITE_URL\}#pricing/.test(page));
    assert.ok(/new URLSearchParams\(window\.location\.search\)\.get\("repo"\)/.test(read('website/app/playground/page.tsx')));
  });
  it('the back link meets the tap-target rule', () => assert.match(page, /inline-flex min-h-11 items-center[^"]*"[^>]*>&larr; Back to GateTest/));
});

describe('agrees with the other repo-URL parser (repo-url.js) wherever both read an address', () => {
  const { parseHostedRepoUrl } = require('../website/app/lib/repo-url.js');
  it('same host, owner and repo for every full-URL form accepted above', () => {
    for (const [input, host, owner, repo] of ACCEPT) {
      const r = parseHostedRepoUrl(input.trim());
      if (!r || input.length > 200) continue; // not an address the other parser reads, or a length-limit case
      assert.deepStrictEqual([r.host === 'github' ? 'github.com' : 'merjax.com', r.owner, r.repo], [host, owner, repo], input);
    }
  });
});

describe('result-page buttons: GitHub scans, Merjax goes where something works', () => {
  const door = '/connect/gluecron';
  it('the door path is the one the site defines', () => {
    assert.match(read('website/app/lib/gluecron-door.ts'), /GLUECRON_DOOR_PATH = "\/connect\/merjax"/);
    assert.ok(fs.existsSync(path.join(ROOT, 'website/app/connect/merjax/page.tsx')));
  });
  it('host -> href and label', () => {
    const gh = P.scanTarget('github.com', 'o', 'r', door, 'https://x.test');
    assert.strictEqual(gh.href, 'https://x.test/playground?repo=' + encodeURIComponent('https://github.com/o/r'));
    assert.deepStrictEqual([gh.improveLabel, gh.scanLabel], ['Improve this score →', 'Scan this repo →']);
    for (const h of ['merjax.com', 'gluecron.com']) {
      const m = P.scanTarget(h, 'o', 'r', door, 'https://x.test');
      assert.strictEqual(m.href, 'https://x.test' + door);
      assert.ok(!/scan/i.test(m.scanLabel + m.improveLabel), 'no label promises a scan that does not start');
      assert.ok(!m.href.includes('/playground'));
    }
  });
  it('no Merjax href points at /playground while that page refuses Merjax (control: it does today)', () => {
    // The playground reads its input through the one chooser (lib/hero-target.js): it is the control,
    // so a change in what the page accepts shows here and not in a source-text guess.
    const pg = read('website/app/playground/page.tsx');
    assert.match(pg, /heroTarget\(repoUrl\)/, 'control: the playground input goes through heroTarget');
    const { heroTarget } = require('../website/app/lib/hero-target.js');
    const refusesMerjax = ['https://merjax.com/o/r', 'https://gluecron.com/o/r'].every((u) => heroTarget(u).kind !== 'repo');
    if (refusesMerjax) assert.ok(!P.scanTarget('merjax.com', 'o', 'r', door).href.includes('/playground'));
    assert.ok(refusesMerjax, 'control: if the playground starts accepting Merjax, relink the Merjax buttons to it and delete this guard');
  });
  it('the page passes the shared door constant, not a typed path', () => {
    assert.match(read('website/app/score/[owner]/[repo]/page.tsx'), /scanTarget\(host, owner, repo, GLUECRON_DOOR_PATH, SITE_URL\)/);
  });
});

describe('an unsupported host with a good name reaches its own state', () => {
  const page = read('website/app/score/[owner]/[repo]/page.tsx');
  it('name validity falls back to GitHub limits when the host is unknown, and the state order picks unsupported-host', () => {
    assert.match(page, /if \(!validName\(owner, repo, host \|\| "github\.com"\)\) notFound\(\);/);
    assert.match(page, /const state = !host \? "unsupported-host"/);
    assert.ok(!/state === "invalid"|"invalid"/.test(page), 'the page has no invalid state: that is the 404 (not-found.tsx)');
    assert.ok(read('website/app/score/[owner]/[repo]/not-found.tsx').includes('That is not a repository address'));
    // Mirror the decision with the real functions: good name + gitlab.com -> unsupported; bad name -> invalid.
    const decide = (o, r, hostParam) => { const host = hostParam === undefined ? 'github.com' : P.supportedHost(hostParam); return !P.validName(o, r, host || 'github.com') ? 'invalid' : !host ? 'unsupported-host' : 'ok'; };
    assert.strictEqual(decide('o', 'r', 'gitlab.com'), 'unsupported-host');
    assert.strictEqual(decide('o', 'r', undefined), 'ok');
    assert.strictEqual(decide('o', 'r', 'merjax.com'), 'ok');
    assert.strictEqual(decide('a', 'b&c', 'gitlab.com'), 'invalid');
  });
});
