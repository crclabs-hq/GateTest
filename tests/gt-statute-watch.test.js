'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { STATUTE_WATCH_LIST, parseStatuteFeedResponse, evaluateStatuteStatus } = require('../scripts/ops/statute-watch-core');

const WATCH_URL = pathToFileURL(path.join(__dirname, '..', 'scripts', 'ops', 'statute-watch.mjs')).href;

describe('statute-watch parser, baseline integrity, security & fail-closed CLI (control pairs)', () => {
  it('covers NZ, UK, EU, AU, and US with non-null structured compilation/revision dates in baseline', () => {
    const jurisdictions = new Set(STATUTE_WATCH_LIST.map((s) => s.jurisdiction));
    for (const code of ['NZ', 'UK', 'EU', 'AU', 'US']) assert.ok(jurisdictions.has(code), `missing ${code}`);
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'statute-watch-baseline.json'), 'utf8'));
    for (const s of STATUTE_WATCH_LIST) {
      const b = baseline.statutes[s.id];
      assert.ok(b && typeof b.fingerprint === 'string' && b.fingerprint.length === 24, `baseline fingerprint missing: ${s.id}`);
      assert.ok(typeof b.revisionDate === 'string' && b.revisionDate.length > 0, `baseline revisionDate empty: ${s.id}`);
      assert.ok(Date.parse(b.checkedAt) <= Date.parse(baseline.updatedAt), `checkedAt after updatedAt: ${s.id}`);
    }
    assert.match(baseline.statutes['au-acl-2010'].revisionDate, /^C\d{4}C\d+/);
  });

  it('parses NZ, UK dc:modified, EU Cellar XML, AU FRL version JSON & Last-Modified; fails closed on spoofed/WAF HTML', () => {
    const pNz = parseStatuteFeedResponse('<div>Version as at 24 January 2026</div>', {}, 'nz-pco-html');
    const pUk1 = parseStatuteFeedResponse('<Legislation><dc:modified>2026-10-29</dc:modified></Legislation>', {}, 'uk-dc-xml');
    const pUk2 = parseStatuteFeedResponse('<Legislation><updated>2099-01-01</updated><dc:modified>2026-10-29</dc:modified></Legislation>', {}, 'uk-dc-xml');
    const pEuObj = parseStatuteFeedResponse('<NOTICE><LASTMODIFICATIONDATE><VALUE>2024-12-31T20:10:26Z</VALUE></LASTMODIFICATIONDATE></NOTICE>', {}, 'eu-cellar-xml');
    const pEuRdf = parseStatuteFeedResponse('<rdf:RDF><cdm:lastModificationDate>2024-12-31T20:10:26Z</cdm:lastModificationDate></rdf:RDF>', {}, 'eu-cellar-xml');
    const pAu = parseStatuteFeedResponse(JSON.stringify({ value: [{ titleId: 'C2004A00109', registerId: 'C2026C00486', compilationNumber: '168', registeredAt: '2026-11-09T16:01:17' }] }), {}, 'au-frl-json');
    const pMeta = parseStatuteFeedResponse('<meta content="2026-04-23" name="dcterms.modified">', {}, 'http-last-modified');
    const pHdr = parseStatuteFeedResponse('<html><body>ok</body></html>', { 'Last-Modified': 'Thu, 23 Apr 2026 11:25:17 GMT' }, 'http-last-modified');

    assert.equal(pNz.revisionDate, '24 January 2026');
    assert.equal(pUk1.fingerprint, pUk2.fingerprint);
    assert.equal(pEuObj.fingerprint, pEuRdf.fingerprint);
    assert.match(pAu.revisionDate, /C2026C00486/);
    assert.equal(pMeta.revisionDate, '2026-04-23');
    assert.equal(pHdr.revisionDate, 'Thu, 23 Apr 2026 11:25:17 GMT');

    // Control: SPA shell / unanchored lastModificationDate HTML / bad JSON / unknown format fail closed.
    assert.equal(parseStatuteFeedResponse('<html><div id="root"></div></html>', {}, 'nz-pco-html').ok, false);
    assert.equal(parseStatuteFeedResponse('<html><script>var lastModificationDate = 1</script><p>hi</p></html>', {}, 'eu-cellar-xml').ok, false);
    assert.equal(parseStatuteFeedResponse('{bad json', {}, 'au-frl-json').ok, false);
    assert.equal(parseStatuteFeedResponse(JSON.stringify({ value: [] }), {}, 'au-frl-json').ok, false);
    assert.equal(parseStatuteFeedResponse('ok', {}, 'unknown-fmt').ok, false);

    const s = STATUTE_WATCH_LIST[0];
    assert.equal(evaluateStatuteStatus(s, pNz, { fingerprint: pNz.fingerprint }).status, 'UNCHANGED');
    assert.equal(evaluateStatuteStatus(s, pNz, { fingerprint: 'older-hash' }).status, 'CHANGED');
    assert.equal(evaluateStatuteStatus(s, pNz, null).reason, 'no_baseline_recorded');
    assert.equal(evaluateStatuteStatus(s, { ok: false, reason: 'http_503' }, { fingerprint: pNz.fingerprint }).status, 'NOT CHECKED');
  });

  it('enforces bounded reads, HTTPS + per-hop host pinning, fail-closed CLI exit codes, and baseline guards', async () => {
    const mod = await import(WATCH_URL);
    assert.throws(() => mod.parseArgs(['--bogus']), /Unknown CLI argument/);
    assert.throws(() => mod.parseArgs(['--jurisdiction=ZZ']), /Unknown jurisdiction/);

    // Bounded reads: content-length & chunked ReadableStream overflow cancel stream cleanly.
    let cancelled = 0;
    const clRes = { headers: new Headers({ 'content-length': '99999999' }), body: { cancel: async () => { cancelled += 1; } } };
    assert.equal((await mod.readBoundedText(clRes, 1024)).reason, 'response_too_large');
    assert.equal(cancelled, 1);
    const streamRes = {
      headers: new Headers(),
      body: { getReader: () => ({ read: async () => ({ done: false, value: new Uint8Array(600) }), cancel: async () => { cancelled += 1; } }) },
    };
    assert.equal((await mod.readBoundedText(streamRes, 1000)).reason, 'response_too_large');
    assert.equal(cancelled, 2);

    // Transport scoping: non-HTTPS feeds are never fetched; every redirect hop is walked
    // manually and pinned to the feed host over HTTPS, else NOT CHECKED (control pairs).
    const ok200 = (url, body) => ({ status: 200, url, headers: new Headers(), text: async () => body });
    const redirectTo = (location) => ({ status: 303, headers: new Headers(location === undefined ? {} : { location }) });
    let fetched = 0;
    const insecure = await mod.probeStatute({ ...STATUTE_WATCH_LIST[0], feedUrl: 'http://www.legislation.govt.nz/x' }, {
      fetchImpl: async () => { fetched += 1; return ok200('http://www.legislation.govt.nz/x', 'Version as at 1 May 2026'); },
    });
    assert.equal(insecure.reason, 'insecure_feed_url');
    assert.equal(fetched, 0);
    const nz = STATUTE_WATCH_LIST[0];
    // Same-host http:// Location (real EU Cellar behaviour) is upgraded to https:// before it is fetched.
    const hops = [];
    const sameHost = await mod.probeStatute(nz, {
      fetchImpl: async (u, opts) => {
        hops.push(u);
        assert.equal(opts.redirect, 'manual');
        return hops.length === 1 ? redirectTo('http://www.legislation.govt.nz/act/moved?x=1') : ok200(u, 'Version as at 1 May 2026');
      },
    });
    assert.equal(sameHost.ok, true);
    assert.deepEqual(hops, [nz.feedUrl, 'https://www.legislation.govt.nz/act/moved?x=1']);
    const offHostHops = [];
    const offHost = await mod.probeStatute(nz, { fetchImpl: async (u) => { offHostHops.push(u); return redirectTo('https://evil.example/whole.html'); } });
    assert.equal(offHost.reason, 'redirect_offhost');
    assert.equal(offHostHops.length, 1, 'off-host Location must never be fetched');
    assert.equal(mod.nextHopUrl(new URL(nz.feedUrl), nz.feedUrl, 'http://www.legislation.govt.nz:8080/x').reason, 'redirect_offhost');
    assert.equal(mod.nextHopUrl(new URL(nz.feedUrl), nz.feedUrl, 'ftp://www.legislation.govt.nz/x').reason, 'redirect_offhost');
    assert.equal(mod.nextHopUrl(new URL(nz.feedUrl), nz.feedUrl, '/act/rel').url, 'https://www.legislation.govt.nz/act/rel');
    assert.equal((await mod.probeStatute(nz, { fetchImpl: async () => redirectTo(undefined) })).reason, 'redirect_without_location');
    assert.equal((await mod.probeStatute(nz, { fetchImpl: async (u) => redirectTo(u) })).reason, 'too_many_redirects');
    const netErr = await mod.probeStatute(nz, { fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); } });
    assert.equal(netErr.reason, 'network_error:ENOTFOUND');
    const netErrNoCode = await mod.probeStatute(nz, { fetchImpl: async () => { throw new TypeError('fetch failed'); } });
    assert.equal(netErrNoCode.reason, 'network_error');

    // Timeout, exitCode 0 (all unchanged), 1 (not checked), 2 (mixed changed + not checked), malformed array baseline & zero-success write guard.
    const abortProbe = await mod.probeStatute(STATUTE_WATCH_LIST[0], {
      fetchImpl: async (_u, { signal }) => new Promise((_r, rej) => { signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); }); }),
      timeoutMs: 15,
    });
    assert.equal(abortProbe.reason, 'timeout');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sw-'));
    const badBase = path.join(tmp, 'bad.json');
    fs.writeFileSync(badBase, JSON.stringify({ statutes: [] }));
    await assert.rejects(() => mod.runWatch(['--jurisdiction=UK'], { baselinePath: badBase, fetchImpl: async () => ({ status: 503, headers: new Headers() }) }), /Malformed baseline/);

    const noWriteBase = path.join(tmp, 'nowrite.json');
    const failRun = await mod.runWatch(['--jurisdiction=UK', '--write-baseline'], { baselinePath: noWriteBase, fetchImpl: async (u) => ({ status: 503, url: u, headers: new Headers() }) });
    assert.equal(failRun.exitCode, 1);
    assert.equal(fs.existsSync(noWriteBase), false);

    const ukBase = path.join(tmp, 'uk.json');
    const seedRun = await mod.runWatch(['--jurisdiction=UK', '--write-baseline'], {
      baselinePath: ukBase, fetchImpl: async (u) => ok200(u, '<dc:modified>2026-10-29</dc:modified>'),
    });
    assert.equal(seedRun.exitCode, 0);
    assert.deepEqual(seedRun.summary.results.map((r) => r.status), ['BASELINED', 'BASELINED']);
    const seeded = JSON.parse(fs.readFileSync(ukBase, 'utf8'));

    // Control pair for --write-baseline: an identical marker stays UNCHANGED (exit 0)...
    const sameRebase = await mod.runWatch(['--jurisdiction=UK', '--write-baseline'], {
      baselinePath: ukBase, fetchImpl: async (u) => ok200(u, '<dc:modified>2026-10-29</dc:modified>'),
    });
    assert.equal(sameRebase.exitCode, 0);
    assert.equal(sameRebase.summary.unchanged, 2);
    // ...while a different marker under --write-baseline is still CHANGED (exit 2) with old + new fingerprints,
    // and only then is the new fingerprint recorded, so the next plain run is UNCHANGED.
    const driftRebase = await mod.runWatch(['--jurisdiction=UK', '--write-baseline'], {
      baselinePath: ukBase, fetchImpl: async (u) => ok200(u, '<dc:modified>2027-03-01</dc:modified>'),
    });
    assert.equal(driftRebase.exitCode, 2);
    assert.equal(driftRebase.summary.changed, 2);
    const drifted = driftRebase.summary.results[0];
    assert.equal(drifted.baselineFingerprint, seeded.statutes['uk-cra-2015'].fingerprint);
    assert.notEqual(drifted.observedFingerprint, drifted.baselineFingerprint);
    assert.equal(JSON.parse(fs.readFileSync(ukBase, 'utf8')).statutes['uk-cra-2015'].fingerprint, drifted.observedFingerprint);
    const afterRebase = await mod.runWatch(['--jurisdiction=UK'], {
      baselinePath: ukBase, fetchImpl: async (u) => ok200(u, '<dc:modified>2027-03-01</dc:modified>'),
    });
    assert.equal(afterRebase.exitCode, 0);
    // Restore the seeded baseline for the mixed-run case below.
    fs.writeFileSync(ukBase, JSON.stringify(seeded));
    let idx = 0;
    const mixedRun = await mod.runWatch(['--jurisdiction=UK'], {
      baselinePath: ukBase,
      fetchImpl: async (u) => ((idx++ === 0)
        ? ok200(u, '<dc:modified>2099-01-01</dc:modified>')
        : { status: 503, url: u, headers: new Headers() }),
    });
    assert.equal(mixedRun.exitCode, 2);
    assert.equal(mixedRun.summary.changed, 1);
    assert.equal(mixedRun.summary.notChecked, 1);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('labels source provenance: official entries use government hosts, the US secondary source is flagged unofficial', () => {
    const OFFICIAL_HOSTS = new Set(['www.legislation.govt.nz', 'www.legislation.gov.uk', 'publications.europa.eu', 'api.prod.legislation.gov.au']);
    for (const s of STATUTE_WATCH_LIST) {
      assert.equal(typeof s.official, 'boolean', `official flag missing: ${s.id}`);
      const host = new URL(s.feedUrl).hostname;
      if (s.official) assert.ok(OFFICIAL_HOSTS.has(host), `${s.id} claims official but reads ${host}`);
      else assert.ok(OFFICIAL_HOSTS.has(host) === false && /unofficial/i.test(s.source || ''), `${s.id} unofficial entry must carry an unofficial source label`);
    }
    const us = STATUTE_WATCH_LIST.find((s) => s.id === 'us-cfaa-1030');
    assert.equal(us.official, false);
    assert.equal(evaluateStatuteStatus(us, { ok: false, reason: 'http_503' }, null).official, false);
    assert.equal(evaluateStatuteStatus(STATUTE_WATCH_LIST[0], { ok: false, reason: 'http_503' }, null).official, true);
  });

  it('direct CLI run exits 0 / 2 / 1 for UNCHANGED / CHANGED / NOT CHECKED and 1 on bad arguments (spawned process)', () => {
    const { spawnSync } = require('node:child_process');
    const cli = path.join(__dirname, '..', 'scripts', 'ops', 'statute-watch.mjs');
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'statute-watch-baseline.json'), 'utf8'));
    const ukDates = Object.fromEntries(STATUTE_WATCH_LIST.filter((s) => s.jurisdiction === 'UK').map((s) => [s.feedUrl, baseline.statutes[s.id].revisionDate]));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sw-cli-'));
    // Offline fetch stub loaded with --import: the CLI resolves the global fetch at call time.
    const stub = path.join(tmp, 'stub.mjs');
    fs.writeFileSync(stub, [
      `const dates = ${JSON.stringify(ukDates)};`,
      'globalThis.fetch = async (u) => {',
      "  const mode = process.env.SW_STUB_MODE;",
      "  if (mode === 'down') return { status: 503, url: u, headers: new Headers() };",
      "  const date = mode === 'drift' ? '2099-01-01' : dates[u];",
      "  return { status: 200, url: u, headers: new Headers(), text: async () => `<dc:modified>${date}</dc:modified>` };",
      '};',
    ].join('\n'));
    const run = (args, mode) => spawnSync(process.execPath, ['--import', pathToFileURL(stub).href, cli, ...args], {
      encoding: 'utf8', env: { ...process.env, SW_STUB_MODE: mode || '' }, timeout: 30000,
    });
    try {
      const same = run(['--jurisdiction=UK', '--json'], 'same');
      assert.equal(same.status, 0, same.stderr);
      assert.equal(JSON.parse(same.stdout).unchanged, 2);
      const drift = run(['--jurisdiction=UK'], 'drift');
      assert.equal(drift.status, 2, drift.stderr);
      assert.match(drift.stdout, /\[CHANGED\s*\] UK uk-cra-2015.*fingerprint [0-9a-f]{24} -> [0-9a-f]{24}/);
      const down = run(['--jurisdiction=UK', '--json'], 'down');
      assert.equal(down.status, 1, down.stderr);
      assert.equal(JSON.parse(down.stdout).notChecked, 2);
      const bad = run(['--bogus']);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /statute-watch error: Unknown CLI argument/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
