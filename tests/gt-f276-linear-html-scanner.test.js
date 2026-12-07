'use strict';

// Control pairs & linear-scaling proofs for [GT-F.276] (KI 214):
// O(n) single-pass HTML scanner and comment blanker immune to unterminated
// comments and repeated `<` sequences.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scanHtmlLinear, stripHtmlCommentsLinear } = require('../src/core/linear-html-scanner');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

function measureMs(fn, reps = 1) {
  const start = process.hrtime.bigint();
  let last;
  for (let i = 0; i < reps; i += 1) last = fn();
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  return { elapsedMs, perRunMs: elapsedMs / reps, result: last };
}

describe('[GT-F.276] linear-html-scanner (KI 214)', () => {
  it('POSITIVE CONTROL: parses real HTML with nested tags, quoted >, raw <script>/<style>, JSX, and comments', () => {
    const html = [
      '<!DOCTYPE html>',
      '<html lang="en">',
      '<!-- Header comment',
      '     spanning two lines -->',
      '<head><meta charset="utf-8"><style>.a > .b { content: "<fake>"; }</style></head>',
      '<body>',
      '  <div id=main data-cond="x > 1 && y < 2" title=\'a > b\' disabled>',
      '    <MyCard.Header role="banner" />',
      '    <script type="text/javascript">if (a < b && c > d) { const s = "<!-- not comment -->"; }</script>',
      '  </div>',
      '</body>',
      '</html>',
    ].join('\n');

    const res = scanHtmlLinear(html);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.unclosedTags, []);
    assert.deepEqual(res.unterminatedComments, []);
    assert.equal(res.comments.length, 1);
    assert.equal(res.comments[0].line, 3);
    assert.equal(res.comments[0].unterminated, false);

    const div = res.tags.find((t) => t.name === 'div' && !t.closing);
    assert.ok(div);
    assert.equal(div.line, 7);
    assert.equal(div.col, 3);
    assert.deepEqual(div.attributes, [
      { name: 'id', value: 'main', quoted: false },
      { name: 'data-cond', value: 'x > 1 && y < 2', quoted: true },
      { name: 'title', value: 'a > b', quoted: true },
      { name: 'disabled', value: '', quoted: false },
    ]);

    const jsx = res.tags.find((t) => t.name === 'MyCard.Header');
    assert.ok(jsx);
    assert.equal(jsx.selfClosing, true);
    assert.equal(jsx.line, 8);

    const scriptOpen = res.tags.find((t) => t.name === 'script' && !t.closing);
    const scriptClose = res.tags.find((t) => t.name === 'script' && t.closing);
    assert.ok(scriptOpen && scriptClose);
    assert.equal(scriptOpen.line, 9);
    assert.equal(res.tags.some((t) => t.name === 'fake'), false);
  });

  it('DIAGNOSTIC CONTROL: reports unclosed tags, unterminated comments, and recovers from malformed <', () => {
    const html = '<div <span id="ok">hi</span>\n<section><p>unclosed\n<!-- never ends';
    const res = scanHtmlLinear(html);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.tags.some((t) => t.name === 'span' && !t.closing), true);
    assert.deepEqual(res.unclosedTags.map((u) => u.name), ['section', 'p']);
    assert.equal(res.unterminatedComments.length, 1);
    assert.equal(res.unterminatedComments[0].line, 3);
    assert.equal(res.unterminatedComments[0].unterminated, true);
  });

  it('THREE-STATE HONESTY: returns NOT CHECKED on non-string or oversized input', () => {
    for (const bad of [null, undefined, 42, { html: '<div/>' }]) {
      const res = scanHtmlLinear(bad);
      assert.equal(res.status, 'NOT CHECKED');
      assert.deepEqual(res.tags, []);
    }
    const oversized = scanHtmlLinear('<div>' + 'a'.repeat(500) + '</div>', { maxBytes: 128 });
    assert.equal(oversized.status, 'NOT CHECKED');
    assert.match(oversized.reason, /maxBytes/);
  });

  it('ADVERSARIAL TIMING: 200k `<`, 200k unterminated comment, and 50k `<!-- ` each finish well under 150ms', () => {
    const repeatedLt = '<'.repeat(200000);
    const longUnterminated = '<!-- ' + 'a'.repeat(200000);
    const repeatedOpenComment = '<!-- '.repeat(50000);
    const unmatchedCloses = '<div>'.repeat(20000) + '</span>'.repeat(20000);

    // Warm up JIT before measuring
    scanHtmlLinear('<'.repeat(1000));
    stripHtmlCommentsLinear('<!-- '.repeat(1000));

    const rLt = measureMs(() => scanHtmlLinear(repeatedLt));
    assert.equal(rLt.result.status, 'PASSED');
    assert.equal(rLt.result.tags.length, 0);
    assert.ok(rLt.elapsedMs < 150, `200k '<' took ${rLt.elapsedMs.toFixed(2)}ms (>= 150ms)`);

    const rLong = measureMs(() => scanHtmlLinear(longUnterminated));
    assert.equal(rLong.result.unterminatedComments.length, 1);
    assert.ok(rLong.elapsedMs < 150, `200k unterminated comment took ${rLong.elapsedMs.toFixed(2)}ms`);

    const rRep = measureMs(() => scanHtmlLinear(repeatedOpenComment));
    assert.equal(rRep.result.unterminatedComments.length, 1);
    assert.ok(rRep.elapsedMs < 150, `50k '<!-- ' took ${rRep.elapsedMs.toFixed(2)}ms`);

    const rStack = measureMs(() => scanHtmlLinear(unmatchedCloses));
    assert.equal(rStack.result.unclosedTags.length, 20000);
    assert.ok(rStack.elapsedMs < 150, `unmatched close stack took ${rStack.elapsedMs.toFixed(2)}ms`);

    const rStrip = measureMs(() => stripHtmlCommentsLinear(repeatedOpenComment));
    assert.equal(rStrip.result.length, repeatedOpenComment.length);
    assert.ok(rStrip.elapsedMs < 150, `stripHtmlCommentsLinear 50k '<!-- ' took ${rStrip.elapsedMs.toFixed(2)}ms`);

    const manyClosed = '<!--a-->'.repeat(25000);
    const rClosed = measureMs(() => stripHtmlCommentsLinear(manyClosed));
    assert.equal(rClosed.result.length, manyClosed.length);
    assert.ok(rClosed.elapsedMs < 150, `stripHtmlCommentsLinear 25k closed comments took ${rClosed.elapsedMs.toFixed(2)}ms`);
  });

  it('LINEAR SCALING CONTROL: CPU-time growth across 8x input stays linear for all adversarial shapes', async () => {
    const shapes = [
      { name: 'repeated-<', make: (n) => '<'.repeat(n), fn: scanHtmlLinear },
      { name: 'unterminated-comment', make: (n) => '<!-- ' + 'a'.repeat(n), fn: scanHtmlLinear },
      { name: 'repeated-open-comment', make: (n) => '<!-- '.repeat(Math.floor(n / 5)), fn: scanHtmlLinear },
      { name: 'strip-open-comment', make: (n) => '<!-- '.repeat(Math.floor(n / 5)), fn: stripHtmlCommentsLinear },
    ];

    for (const { name, make, fn } of shapes) {
      // maxEscalation: 8 keeps the largest climbed input (1.28 MB) safely inside scanHtmlLinear's 5 MB DEFAULT_MAX_BYTES.
      await assertGrowsLinearly(assert, name, (n) => {
        const input = make(n);
        return () => {
          const res = fn(input);
          if (typeof res === 'string') {
            assert.equal(res.length, input.length);
          } else {
            assert.equal(res.status, 'PASSED');
          }
        };
      }, { sizes: [20000, 160000], maxEscalation: 8 });
    }
  });

  it('QUADRATIC CONTROL: assertGrowsLinearly rejects a naive O(n^2) angle-bracket scanner', async () => {
    // Mimics pre-KI-214 quadratic scanning: each `<` scans forward char-by-char to EOF looking for `>`.
    // Using an explicit charCodeAt loop (rather than String.prototype.indexOf) avoids V8 SIMD memchr
    // shrinking the quadratic term relative to O(n) builtin-call overhead on x86_64 CI runners, so the
    // 8x growth ratio stays tightly near the theoretical 64x (far above the 22.6x limit).
    function naiveQuadraticScan(src) {
      let misses = 0;
      for (let i = 0; i < src.length; i += 1) {
        if (src.charCodeAt(i) === 60) {
          let found = false;
          for (let j = i + 1; j < src.length; j += 1) {
            if (src.charCodeAt(j) === 62) { found = true; break; }
          }
          if (!found) misses += 1;
        }
      }
      return misses;
    }

    // Warm up JIT before measuring so V8 tier-up cannot skew small vs large samples mid-round.
    for (let w = 0; w < 5; w += 1) assert.equal(naiveQuadraticScan('<'.repeat(500)), 500);

    await assert.rejects(
      assertGrowsLinearly(assert, 'naive-quadratic-<', (n) => {
        const input = '<'.repeat(n);
        return () => {
          assert.equal(naiveQuadraticScan(input), n);
        };
      }, { sizes: [500, 4000], maxEscalation: 1 }),
      /super-linear growth/,
    );
  });

  it('COMMENT BLANKER CONTROL PAIR: preserves exact line numbers and blanks unterminated comments', () => {
    const clean = '<div>\n  <p>Hello</p>\n</div>';
    assert.equal(stripHtmlCommentsLinear(clean), clean);
    assert.equal(stripHtmlCommentsLinear(null), '');

    const input = '<a>\n<!-- line2\nline3 -->\n<b>\n<!-- tail\nline6';
    const stripped = stripHtmlCommentsLinear(input);
    assert.equal(stripped.length, input.length);
    assert.equal(stripped.split('\n').length, input.split('\n').length);
    assert.equal(stripped.split('\n')[0], '<a>');
    assert.equal(stripped.split('\n')[3], '<b>');
    assert.equal(stripped.includes('<!--'), false);
    assert.equal(stripped.includes('tail'), false);
    assert.equal(stripped.includes('line6'), false);
  });

  it('PRODUCTION WIRING CONTROL PAIR: scan-scope isSpaShell/isScriptCarrier + accessibility HTML checks stay accurate and O(n)', async () => {
    const { isSpaShell, isScriptCarrier } = require('../src/core/scan-scope');
    const AccessibilityModule = require('../src/modules/accessibility');

    // Control pair: scan-scope SPA shell & script carrier detection
    assert.equal(isSpaShell('<html><body><div id="root"></div><script>boot()</script></body></html>'), true);
    assert.equal(isSpaShell('<html><body><div id="root"></div><p>Real page copy longer than forty characters here.</p></body></html>'), false);
    assert.equal(isScriptCarrier('<html><head></head><body><script>close()</script><!-- c --></body></html>'), true);
    assert.equal(isScriptCarrier('<html><head></head><body><main><p>content</p></main></body></html>'), false);

    // Pathological repeated `<div ` (previously quadratic in isSpaShell) runs in linear O(n) time
    await assertGrowsLinearly(assert, 'isSpaShell-repeated-div', (n) => {
      const html = `<html><body>${'<div '.repeat(Math.floor(n / 5))}</body></html>`;
      return () => { assert.equal(isSpaShell(html), false); };
    }, { sizes: [20000, 160000], maxEscalation: 8 });

    // Control pair: accessibility _checkFormLabels & _checkHeadingHierarchy use linear HTML comment stripping
    const mod = new AccessibilityModule();
    const runChecks = (html) => {
      const checks = [];
      const res = { addCheck(name, passed, details = {}) { if (!passed) checks.push({ name, ...details }); } };
      mod._checkFormLabels('page.html', html, res);
      mod._checkHeadingHierarchy('page.html', html, res);
      return checks;
    };
    const quiet = runChecks('<html><body><!-- <input type="text"> <h3>skip</h3> --><h1>Title</h1><h2>Sub</h2><!-- unterminated <input type="email">');
    assert.deepEqual(quiet, []);
    const loud = runChecks('<html><body><h1>Title</h1><h3>Skip</h3><input type="text"></body></html>');
    assert.equal(loud.some((c) => c.name === 'a11y:input-label:page.html'), true);
    assert.equal(loud.some((c) => c.name === 'a11y:heading-hierarchy:page.html'), true);
  });
});
