/**
 * /scan/status must not decide "No scan found" before it has read the URL.
 *
 * Defect (2026-11-14, real Stripe sandbox purchase): the page's params start
 * as {id:"", repo:""} and are filled by an effect. The trigger effect ran on
 * that first empty commit, hit "no repo" and set the sticky noScan flag, so
 * every paid redirect (?session_id=...&repo_url=...) landed on the not-found
 * state. The decision now waits for `paramsRead`.
 *
 * The decision is a zero-import .ts loaded through tests/helpers/load-ts-route.js (no Node-version skip); the
 * wiring is pinned on source text (this repo has no React renderer).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'website', 'app', 'scan', 'status');
const { loadTsRoute } = require('./helpers/load-ts-route');
const link = loadTsRoute('app/scan/status/scan-link.ts');

const EMPTY = { id: '', repo: '', tier: 'quick' };
const paid = '?session_id=cs_test_abc&repo_url=https%3A%2F%2Fgithub.com%2Facme%2Fapp&tier=quick';

describe('scan status link decision', () => {
  it('waits while the URL has not been read (empty params are unknown, not "no scan")', () => {
    assert.equal(link.decideScanLink(EMPTY, false), 'waiting');
  });

  it('CONTROL: a paid redirect (session_id + repo_url) never reaches the not-found state', () => {
    const params = link.paramsFromSearch(paid);
    assert.equal(params.id, 'cs_test_abc');
    assert.equal(params.repo, 'https://github.com/acme/app');
    assert.equal(link.decideScanLink(EMPTY, false), 'waiting');
    // A session is looked up first (the stored scan decides), even though the link carries the repo too.
    assert.equal(link.decideScanLink(params, true), 'lookup');
  });

  it('CONTROL: a repo with no session id is started (the free path: one run, nothing stored to look up)', () => {
    assert.equal(link.decideScanLink(link.paramsFromSearch('?repo=https%3A%2F%2Fgithub.com%2Facme%2Fapp'), true), 'start');
  });

  it('a session id alone is looked up, not declared missing', () => {
    assert.equal(link.decideScanLink(link.paramsFromSearch('?session_id=cs_test_abc'), true), 'lookup');
  });

  it('CONTROL: a link with no id and no repo, once read, is "none" (not found)', () => {
    assert.equal(link.decideScanLink(link.paramsFromSearch(''), true), 'none');
  });

  it('a malformed percent sequence in repo_url does not throw and still yields a decision', () => {
    let params;
    assert.doesNotThrow(() => { params = link.paramsFromSearch('?session_id=cs_test_abc&repo_url=https%3A%2F%2Fgithub.com%2Facme%2F%25zz'); });
    assert.equal(params.repo, 'https://github.com/acme/%zz');
    assert.equal(link.decideScanLink(params, true), 'lookup');
  });

  it('CONTROL: a normally encoded and a double-encoded repo_url still decode as before', () => {
    assert.equal(link.paramsFromSearch('?repo_url=https%3A%2F%2Fgithub.com%2Facme%2Fapp').repo, 'https://github.com/acme/app');
    assert.equal(link.paramsFromSearch('?repo_url=https%253A%252F%252Fgithub.com%252Facme%252Fapp').repo, 'https://github.com/acme/app');
  });
});

describe('scan status page wiring', () => {
  const src = fs.readFileSync(path.join(DIR, 'page.tsx'), 'utf8');

  it('the trigger effect asks decideScanLink and returns while waiting', () => {
    assert.match(src, /decideScanLink\(params, paramsRead\)/);
    assert.match(src, /decision === "waiting"\) return;/);
    assert.match(src, /decision === "none"\) \{[^}]*setNoScan\(true\)/);
  });

  it('setNoScan(true) for a missing repo is only reachable through the decision', () => {
    assert.doesNotMatch(src, /if \(!params\.repo\) \{\s*\/\/ No session id/);
  });

  it('params and the read flag are set together by the same effect', () => {
    assert.match(src, /setParams\(paramsFromSearch\(window\.location\.search\)\);\s*setParamsRead\(true\);/);
  });
});
