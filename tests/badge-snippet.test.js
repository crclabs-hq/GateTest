'use strict';
// GT-C.26: the embeddable snippet generator.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { badgeSnippets, badgeUrls } = require('../website/app/lib/badge-snippet.js');

describe('badgeSnippets', () => {
  it('builds markdown, html and iframe from one URL', () => {
    const s = badgeSnippets('acme', 'web', 'https://x.test');
    assert.ok(s.markdown.startsWith('[![GateTest verdict](https://x.test/api/badge/verdict/acme/web.svg)]'));
    assert.ok(s.html.includes('src="https://x.test/api/badge/verdict/acme/web.svg"'));
    assert.ok(s.iframe.startsWith('<iframe src="https://x.test/api/badge/verdict/acme/web.svg"'));
  });
  it('control: a name that is not plain owner/repo yields no snippet', () => {
    for (const bad of [['a/b', 'c'], ['a', '../c'], ['', 'c'], ['a', 'c"><script>']]) {
      assert.strictEqual(badgeSnippets(bad[0], bad[1], 'https://x.test'), null);
      assert.strictEqual(badgeUrls(bad[0], bad[1], 'https://x.test'), null);
    }
  });
});
