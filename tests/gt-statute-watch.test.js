'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  STATUTE_WATCH_LIST,
  parseStatuteFeedResponse,
  evaluateStatuteStatus,
} = require('../scripts/ops/statute-watch-core');

describe('global statute-watch registry, parser, and 3-state honesty', () => {
  it('covers NZ, UK, EU, AU, and US core statutes with baseline fingerprints recorded', () => {
    const jurisdictions = new Set(STATUTE_WATCH_LIST.map((s) => s.jurisdiction));
    for (const code of ['NZ', 'UK', 'EU', 'AU', 'US']) assert.ok(jurisdictions.has(code), `missing ${code}`);
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'statute-watch-baseline.json'), 'utf8'));
    for (const s of STATUTE_WATCH_LIST) {
      assert.ok(baseline.statutes[s.id] && baseline.statutes[s.id].fingerprint, `baseline missing ${s.id}`);
    }
  });

  it('extracts NZ PCO HTML, XML, and UK Atom revisions and flags UNCHANGED / CHANGED / NOT CHECKED', () => {
    const nzHtml = '<html><body><div class="version">Version as at 24 January 2026</div></body></html>';
    const ukAtom = '<feed><updated>2026-12-08T00:00:00Z</updated></feed>';
    const euXml = '<rdf:RDF><cdm:lastModificationDate>2024-12-31T20:10:26Z</cdm:lastModificationDate></rdf:RDF>';

    const pNz = parseStatuteFeedResponse(nzHtml, {}, 'nz-pco-html');
    const pUk = parseStatuteFeedResponse(ukAtom, {}, 'atom');
    const pEu = parseStatuteFeedResponse(euXml, {}, 'xml');
    assert.equal(pNz.revisionDate, '24 January 2026');
    assert.equal(pUk.revisionDate, '2026-12-08T00:00:00Z');
    assert.equal(pEu.revisionDate, '2024-12-31T20:10:26Z');

    const s = STATUTE_WATCH_LIST[0];
    assert.equal(evaluateStatuteStatus(s, pNz, { fingerprint: pNz.fingerprint }).status, 'UNCHANGED');
    assert.equal(evaluateStatuteStatus(s, pNz, { fingerprint: 'older-hash' }).status, 'CHANGED');
    assert.equal(evaluateStatuteStatus(s, { ok: false, reason: 'http_503' }, { fingerprint: pNz.fingerprint }).status, 'NOT CHECKED');
    assert.equal(evaluateStatuteStatus(s, pNz, null).status, 'NOT CHECKED');
    assert.equal(parseStatuteFeedResponse('', {}, 'xml').ok, false);
  });
});
