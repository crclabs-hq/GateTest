'use strict';

// The one definition of "refused by bot protection" against REAL responses from a
// real local server. (What every module does with each case is pinned by
// tests/not-checked-live-table.test.js.)

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { serve, closeServers } = require('./helpers/live-fixture');
const { accessBlock } = require('../src/modules/live-access');

after(closeServers);

async function realHead(name) {
  const res = await fetch(await serve(name));
  const title = (/<title>([^<]*)<\/title>/.exec(await res.text()) || [])[1];
  return { status: res.status, headers: Object.fromEntries(res.headers), title };
}

test('accessBlock on real responses: 429 and a signalled challenge are refusals', async () => {
  assert.match(accessBlock(await realHead('l429')), /rate-limited/);
  assert.match(accessBlock(await realHead('ch403')), /bot challenge/);
  assert.match(accessBlock(await realHead('chTitle')), /challenge page/, 'an interstitial title on a 403 counts');
});

test('accessBlock on real responses: a CDN server header alone, a plain 403, a 500, a 200 are not refusals', async () => {
  assert.equal(accessBlock(await realHead('c403')), null, '403 + server: cloudflare + ordinary app HTML is a finding');
  assert.equal(accessBlock(await realHead('c503')), null, 'a CDN maintenance 503 is a finding');
  assert.equal(accessBlock(await realHead('p403')), null, 'a plain 403 is a finding, as before');
  assert.equal(accessBlock(await realHead('e500')), null);
  assert.equal(accessBlock(await realHead('ok')), null);
  assert.equal(accessBlock(await realHead('denied200')), null, 'a 2xx titled "Access Denied Policy" is a normal page');
});
