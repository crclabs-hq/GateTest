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

  it('enforces bounded reads, API-key HTTPS host scoping, fail-closed CLI exit codes, and baseline guards', async () => {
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

    // PCO API key only sent to https://api.legislation.govt.nz with redirect:'manual'.
    const origKey = process.env.PCO_LEGISLATION_API_KEY;
    process.env.PCO_LEGISLATION_API_KEY = 'secret-pco-key';
    try {
      const seen = [];
      await mod.probeStatute({ ...STATUTE_WATCH_LIST[0], feedUrl: 'https://www.legislation.govt.nz/x' }, {
        fetchImpl: async (_u, opts) => { seen.push(opts); return { status: 200, headers: new Headers(), text: async () => 'Version as at 1 May 2026' }; },
      });
      assert.equal(seen[0].headers['x-api-key'], undefined);
      const redir = await mod.probeStatute({ ...STATUTE_WATCH_LIST[0], feedUrl: 'https://api.legislation.govt.nz/v0/works' }, {
        fetchImpl: async (_u, opts) => { seen.push(opts); return { status: 302, headers: new Headers() }; },
      });
      assert.equal(seen[1].headers['x-api-key'], 'secret-pco-key');
      assert.equal(seen[1].redirect, 'manual');
      assert.equal(redir.reason, 'http_302');
    } finally {
      if (origKey === undefined) delete process.env.PCO_LEGISLATION_API_KEY;
      else process.env.PCO_LEGISLATION_API_KEY = origKey;
    }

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
    const failRun = await mod.runWatch(['--jurisdiction=UK', '--write-baseline'], { baselinePath: noWriteBase, fetchImpl: async () => ({ status: 503, headers: new Headers() }) });
    assert.equal(failRun.exitCode, 1);
    assert.equal(fs.existsSync(noWriteBase), false);

    const ukBase = path.join(tmp, 'uk.json');
    const seedRun = await mod.runWatch(['--jurisdiction=UK', '--write-baseline'], {
      baselinePath: ukBase, fetchImpl: async () => ({ status: 200, headers: new Headers(), text: async () => '<dc:modified>2026-10-29</dc:modified>' }),
    });
    assert.equal(seedRun.exitCode, 0);
    let idx = 0;
    const mixedRun = await mod.runWatch(['--jurisdiction=UK'], {
      baselinePath: ukBase,
      fetchImpl: async () => ((idx++ === 0)
        ? { status: 200, headers: new Headers(), text: async () => '<dc:modified>2099-01-01</dc:modified>' }
        : { status: 503, headers: new Headers() }),
    });
    assert.equal(mixedRun.exitCode, 2);
    assert.equal(mixedRun.summary.changed, 1);
    assert.equal(mixedRun.summary.notChecked, 1);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
