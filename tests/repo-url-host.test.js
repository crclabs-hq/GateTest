'use strict';
/**
 * The host of a scan is the PARSED hostname of the repo URL, never a substring
 * (reviewer, d326fe02): `https://github.com/gluecron.com/x/y` and
 * `https://evil.test/gluecron.com/o/r` used to be classified Gluecron and read
 * Gluecron repo x/y (o/r) with the box credential. Through the real runScan with
 * a recording gluecron-client double (the only way out of runScan to either git
 * host): an invalid URL makes zero requests to either host; a valid one reaches
 * the right host with the right owner/repo.
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { parseHostedRepoUrl } = require('../website/app/lib/repo-url.js');

const spy = { auth: [], load: [] };
let runScan;
before(() => {
  ({ runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database'); } },
    './gluecron-client': {
      withoutServerCredential: async (_h, _t, fn) => fn(),
      isGitHostReadError: () => false,
      resolveRepoAuth: async (...a) => { spy.auth.push(a); return { token: 'tok', source: 'gluecron' }; },
      loadRepoFiles: async (...a) => { spy.load.push(a); throw new Error('stop'); },
      loadGitlabRepoFiles: async () => { throw new Error('unused'); },
      isRepoNotFound: () => false,
    },
  }));
});

// url -> expected [host, owner, repo], or null = invalid (zero requests to either host)
const TABLE = [
  ['https://github.com/o/r', ['github', 'o', 'r']],
  ['https://gluecron.com/o/r', ['gluecron', 'o', 'r']],
  ['https://GITHUB.com/o/r', ['github', 'o', 'r']],            // hostnames are case-insensitive
  ['https://github.com./o/r', null],                           // a trailing dot is not an exact host match (tests/repo-url.test.js)
  ['https://gluecron.com/o/r.git', ['gluecron', 'o', 'r']],    // optional .git
  ['https://gluecron.com/o/r/', ['gluecron', 'o', 'r']],       // optional trailing slash
  ['http://github.com/o/r', ['github', 'o', 'r']],             // http: the queue recogniser accepts it; reads use our own HTTPS API calls
  ['github.com/o/r', ['github', 'o', 'r']],                    // scheme-less: the checkout accepts any text containing the host
  ['https://www.github.com/o/r', ['github', 'o', 'r']],        // www. for GitHub only, as isGitRepoUrl allows
  ['https://github.com/gluecron.com/x/y', ['github', 'gluecron.com', 'x']], // measured: was Gluecron x/y. The host is GitHub's, so GitHub's gluecron.com/x is read: never the other host
  ['https://evil.test/gluecron.com/o/r', null],                // measured: was Gluecron o/r
  ['https://gluecron.com@github.com/o/r', null],               // userinfo
  ['https://github.com:8443/o/r', null],                       // port
  ['https://github.com/o/r/extra/gluecron.com/x/y', ['github', 'o', 'r']], // a deep link (tests/repo-url.test.js accepts /tree/main): owner/repo are the first two segments, on the URL's own host
  ['https://www.gluecron.com/o/r', ['gluecron', 'o', 'r']],    // the shared parser lists www. for both hosts
  ['https://github.com.evil.test/o/r', null],
  ['https://notgithub.com/o/r', null],
  ['git@github.com:o/r.git', null],                            // scp-style: no existing caller sends it
  ['ssh://git@github.com/o/r', null],
  ['git://github.com/o/r', null],
  ['https://github.com/o/..', null],
  ['https://github.com/o/%2e%2e', null],
  ['https://github.com/o%2Fx/r', null],
  ['https://github.com/o', null],
  ['https://github.com/o/.git', null],
  ['', null],
];

describe('the one parser keeps its host list equal to the scan hosts', () => {
  it('every scan-history-store host domain parses to its own host, so the two definitions cannot drift', () => {
    const { SCAN_HOSTS, hostDomainOf } = require('../website/app/lib/scan-history-store.js');
    assert.deepEqual(SCAN_HOSTS, ['github.com', 'gluecron.com']);
    for (const kind of ['github', 'gluecron']) {
      assert.deepEqual(parseHostedRepoUrl(`https://${hostDomainOf(kind)}/o/r`), { host: kind, owner: 'o', repo: 'r' });
    }
  });
});

describe('parseHostedRepoUrl', () => {
  for (const [url, want] of TABLE) {
    it(`${JSON.stringify(url)} -> ${want ? want.join(' ') : 'invalid'}`, () => {
      const got = parseHostedRepoUrl(url);
      if (want === null) assert.equal(got, null);
      else assert.deepEqual([got.host, got.owner, got.repo], want);
    });
  }
  it('non-strings are invalid', () => {
    for (const v of [undefined, null, 5, {}, ['https://github.com/o/r']]) assert.equal(parseHostedRepoUrl(v), null);
  });
});

describe('through the real runScan: zero cross-host requests', () => {
  for (const [url, want] of TABLE.filter(([u]) => u)) {
    it(`${url}`, async () => {
      spy.auth.length = 0; spy.load.length = 0;
      const res = await runScan(url, 'quick', {});
      if (want === null) {
        assert.equal(res.status, 'failed');
        assert.match(res.error, /Invalid repository URL/);
        assert.equal(spy.auth.length, 0, 'no ping, no tree, no contents on either host');
        assert.equal(spy.load.length, 0);
      } else {
        const [host, owner, repo] = want;
        assert.deepEqual(spy.auth[0].slice(0, 2), [owner, repo]);
        assert.deepEqual(spy.auth[0][2], { host });
        assert.equal(spy.load[0][4].host, host);
        assert.deepEqual(spy.load[0].slice(0, 2), [owner, repo]);
      }
    });
  }
});
