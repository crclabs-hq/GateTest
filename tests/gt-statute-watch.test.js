'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  STATUTE_WATCH_LIST,
  parseStatuteFeedResponse,
  evaluateStatuteStatus,
} = require('../scripts/ops/statute-watch-core');

const WATCH_URL = pathToFileURL(path.join(__dirname, '..', 'scripts', 'ops', 'statute-watch.mjs')).href;

describe('statute-watch parser, baseline integrity, and fail-closed CLI (control pairs)', () => {
  it('covers NZ, UK, EU, AU, and US with non-null structured revision dates in baseline', () => {
    const jurisdictions = new Set(STATUTE_WATCH_LIST.map((s) => s.jurisdiction));
    for (const code of ['NZ', 'UK', 'EU', 'AU', 'US']) assert.ok(jurisdictions.has(code), `missing ${code}`);
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'statute-watch-baseline.json'), 'utf8'));
    for (const s of STATUTE_WATCH_LIST) {
      const b = baseline.statutes[s.id];
      assert.ok(b && typeof b.fingerprint === 'string' && b.fingerprint.length === 24, `baseline fingerprint missing: ${s.id}`);
      assert.ok(typeof b.revisionDate === 'string' && b.revisionDate.length > 0, `baseline revisionDate null/empty: ${s.id}`);
    }
  });

  it('parses NZ, UK dc:modified, EU Cellar, AU FRL JSON, and reverse-order meta; fails closed on SPA/WAF/empty HTML', () => {
    const pNz = parseStatuteFeedResponse('<div>Version as at 24 January 2026</div>', {}, 'nz-pco-html');
    const pUk1 = parseStatuteFeedResponse('<Legislation><ukm:Metadata><dc:modified>2026-10-29</dc:modified></ukm:Metadata></Legislation>', {}, 'uk-dc-xml');
    const pUk2 = parseStatuteFeedResponse('<Legislation><updated>2099-01-01</updated><dc:modified>2026-10-29</dc:modified></Legislation>', {}, 'uk-dc-xml');
    const pEu = parseStatuteFeedResponse('<rdf:RDF><cdm:lastModificationDate>2024-12-31T20:10:26Z</cdm:lastModificationDate></rdf:RDF>', {}, 'eu-cellar-xml');
    const pAu = parseStatuteFeedResponse(JSON.stringify({ id: 'C2004A00109', status: 'InForce', isInForce: true, hasCommencedUnincorporatedAmendments: false, statusHistory: [{ start: '1974-08-24T00:00:00' }] }), {}, 'au-frl-json');
    const pMeta = parseStatuteFeedResponse('<meta content="2026-04-23" name="dcterms.modified">', {}, 'http-last-modified');

    assert.equal(pNz.revisionDate, '24 January 2026');
    assert.equal(pUk1.fingerprint, pUk2.fingerprint); // UK ignores live feed <updated>, tracks dc:modified only
    assert.equal(pEu.revisionDate, '2024-12-31T20:10:26Z');
    assert.equal(pAu.ok, true);
    assert.equal(pMeta.revisionDate, '2026-04-23');

    // Control: SPA shell / WAF challenge / invalid JSON / unknown format MUST fail closed (NOT ok:true).
    assert.equal(parseStatuteFeedResponse('<html><body><div id="root"></div></body></html>', {}, 'nz-pco-html').ok, false);
    assert.equal(parseStatuteFeedResponse('<html>Cloudflare challenge</html>', {}, 'uk-dc-xml').ok, false);
    assert.equal(parseStatuteFeedResponse('{bad json', {}, 'au-frl-json').ok, false);
    assert.equal(parseStatuteFeedResponse('ok', {}, 'unknown-fmt').ok, false);

    const s = STATUTE_WATCH_LIST[0];
    assert.equal(evaluateStatuteStatus(s, pNz, { fingerprint: pNz.fingerprint }).status, 'UNCHANGED');
    assert.equal(evaluateStatuteStatus(s, pNz, { fingerprint: 'older-hash' }).status, 'CHANGED');
    assert.equal(evaluateStatuteStatus(s, { ok: false, reason: 'http_503' }, { fingerprint: pNz.fingerprint }).status, 'NOT CHECKED');
  });

  it('enforces fail-closed CLI arg parsing, non-200/timeout handling, and non-zero exit codes on NOT CHECKED & CHANGED', async () => {
    const mod = await import(WATCH_URL);
    assert.throws(() => mod.parseArgs(['--bogus']), /Unknown CLI argument/);
    assert.throws(() => mod.parseArgs(['--jurisdiction=ZZ']), /Unknown jurisdiction/);

    const errProbe = await mod.probeStatute(STATUTE_WATCH_LIST[0], {
      fetchImpl: async () => ({ status: 503, headers: new Headers(), text: async () => 'down' }),
    });
    assert.equal(errProbe.ok, false);
    assert.equal(errProbe.reason, 'http_503');

    const abortProbe = await mod.probeStatute(STATUTE_WATCH_LIST[0], {
      fetchImpl: async (_u, { signal }) => new Promise((_res, rej) => {
        signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
      }),
      timeoutMs: 15,
    });
    assert.equal(abortProbe.ok, false);
    assert.equal(abortProbe.reason, 'timeout');

    const failRun = await mod.runWatch(['--jurisdiction=UK'], {
      fetchImpl: async () => ({ status: 503, headers: new Headers(), text: async () => '' }),
    });
    assert.equal(failRun.exitCode, 1);
    assert.equal(failRun.summary.notChecked, 2);

    const changedRun = await mod.runWatch(['--jurisdiction=UK'], {
      fetchImpl: async () => ({ status: 200, headers: new Headers(), text: async () => '<dc:modified>2099-12-31</dc:modified>' }),
    });
    assert.equal(changedRun.exitCode, 2);
    assert.equal(changedRun.summary.changed, 2);
  });
});
