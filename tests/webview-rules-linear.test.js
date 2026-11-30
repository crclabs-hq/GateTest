'use strict';
// The WebView rules read a file in linear time on hostile input (review of PR
// a8fbd689: a from-zero line count per finding, a tag scan to end of file and a
// handler lookup per tag made four shapes quadratic: 31 s at 500 KB).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear, cpuClock } = require('./helpers/bounded-work');
const { findWebViewHtmlIssues } = require('../src/core/webview-rules');

const I = 'import { WebView } from "react-native-webview";\n';
const SHAPES = {
  'repeated unclosed <WebView ': (n) => I + '<WebView '.repeat(Math.floor(n / 9)),
  'repeated unclosed handler prop': (n) => I + 'const x = <WebView source={{html:d}} onShouldStartLoadWithRequest={'.repeat(Math.floor(n / 60)),
  'repeated closed tags, one finding each': (n) => I + 'const x = <WebView source={{html:d}} originWhitelist={["a"]} onShouldStartLoadWithRequest={(r)=>true} />;\n'.repeat(Math.floor(n / 100)),
  'one handler const and one WebView per line': (n) => I + 'const onNav=(r)=>true;\n<WebView source={{html:d}} onShouldStartLoadWithRequest={onNav} />\n'.repeat(Math.floor(n / 90)),
};

describe('webview rules are linear', () => {
  for (const [label, make] of Object.entries(SHAPES)) {
    it(`${label}: cost grows no faster than the input`, async () => {
      await assertNotSuperlinear(assert, label, (n) => { const s = make(n); return () => findWebViewHtmlIssues(s); }, { sizes: [100000, 400000] });
    });
    it(`${label}: 1 MB stays under an absolute CPU bound`, () => {
      const s = make(1000000);
      const t = cpuClock();
      findWebViewHtmlIssues(s);
      assert.ok(cpuClock() - t < 2500, 'one megabyte read in under 2.5 s of CPU (linear code takes tens of milliseconds)');
    });
  }
  it('the closed-tag shape still reports one finding per tag (the bound is not a skip)', () => {
    const s = SHAPES['repeated closed tags, one finding each'](20000);
    assert.strictEqual(findWebViewHtmlIssues(s).length, 2 * Math.floor(20000 / 100));
  });
});
