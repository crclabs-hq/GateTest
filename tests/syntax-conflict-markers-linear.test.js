'use strict';

// syntax:conflict-marker cost grows linearly with the file. Review of c14dfd97:
// once a file held one `<<<<<<<`, every unclosed literal opener (`/*`, `[[`,
// a heredoc, `<pre>`) searched to the end of the file, and the per-line
// `(?!.*close)` lookaheads rescanned the rest of the line at every opener, so
// 87k `/*` lines (~260 KB) took 33 s. The bound is on growth, not on the clock
// (tests/helpers/bounded-work.js): x8 input must cost well under x64.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { findConflictMarkers } = require('../src/modules/syntax-conflict-markers');
const { assertNotSuperlinear, measureGrowth } = require('./helpers/bounded-work');

// One window per shape, no climb (maxEscalation: 1). The helper's default climb doubles the window until the
// large run costs 100 ms of CPU, which for these cheap, linear scans meant x32-x64 sizes and ~19 s CPU for the file;
// the defects guarded here were quadratic with large constants (87k lines took 33 s), so a x8 window of 4000 -> 32000
// lines already separates linear (~x8) from quadratic (~x64) by a wide margin.
const WINDOW = { sizes: [4000, 32000], maxEscalation: 1 };
const MARKER = '<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n';
const SHAPES = {
  'unclosed block comments, one per line': (n) => '/* open\n'.repeat(n),
  'unclosed Lua long brackets, one per line': (n) => 'x = [[ open\n'.repeat(n),
  'heredocs that never end, one per line': (n) => 'cat <<EOF\n'.repeat(n),
  'heredocs with distinct ids that never end': (n) => Array.from({ length: n }, (_, i) => `cat <<ID${i}\n`).join(''),
  'unclosed <pre> in HTML, one per line': (n) => '<pre>\n'.repeat(n),
  'unclosed markup comments, one per line': (n) => '<!-- open\n'.repeat(n),
  'one long line of openers': (n) => '/*'.repeat(n * 4) + '\n',
  'one long line of Lua openers': (n) => '[['.repeat(n * 4) + '\n',
  // Review of f35cf99f: the shape that was quadratic in the old per-line Lua lookahead.
  'one long line of closed Lua pairs': (n) => '[[]]'.repeat(n * 4) + '\n',
  // Review of 0d07dc7f: the YAML block-scalar header test backtracked over the rest of the line at every
  // `- | #` when the line ends in a lone CR or U+2028 (which `.` does not cross).
  'YAML: one long line of block-scalar headers ending in U+2028': (n) => '- | #'.repeat(n) + '\u2028\n',
  'YAML: one long line of block-scalar headers ending in a lone CR': (n) => '- | #'.repeat(n) + '\r',
};
const fileFor = (shape) => (shape.startsWith('YAML') ? 'a.yml' : shape.includes('HTML') || shape.includes('markup') ? 'page.html' : 'script.sh');

describe('syntax:conflict-marker — cost grows linearly with the file', () => {
  for (const [shape, body] of Object.entries(SHAPES)) {
    it(shape, async () => {
      await assertNotSuperlinear(assert, `conflict markers: ${shape}`, (n) => {
        const content = MARKER + body(n);
        return () => findConflictMarkers(content, fileFor(shape));
      }, WINDOW);
    });
  }

  // Review of f35cf99f: one finder per distinct closing token, each never closed, scanned the rest of the
  // file per token. A file of size S holds about sqrt(S) distinct Rust raw-string (`r#..#"`) or Lua
  // (`[=..=[`) openers, so the cost grew as S^1.5, which the x^1.5 limit above cannot tell from its own
  // threshold; this asserts growth under x^1.25 instead (x16 input: linear ~16, S^1.5 ~64, limit 32).
  for (const [family, opener] of [['Rust raw strings', (k) => `let s = r${'#'.repeat(k)}"open`], ['Lua long strings', (k) => `s = [${'='.repeat(k)}[ open`]]) {
    it(`distinct never-closed ${family} openers (one per level, deepest first)`, async () => {
      const make = (size) => {
        const levels = Math.round(Math.sqrt(size));
        // the openers, then short lines each never-closed token used to scan again
        const content = MARKER + Array.from({ length: levels }, (_, i) => opener(levels - i)).join('\n') + '\n' + 'x\n'.repeat(size / 4);
        return () => findConflictMarkers(content, 'lib.rs');
      };
      const m = await measureGrowth(make, { sizes: [40000, 640000], maxEscalation: 1 });
      assert.ok(!m.notChecked && m.ratio < m.k ** 1.25, `x${m.k} input took x${m.ratio.toFixed(1)} time (limit x${(m.k ** 1.25).toFixed(1)})`);
    });
  }

  // Review of 15199cd7: on ONE line, each distinct `=` level's opener looked up its close with a
  // lastIndexOf over the whole line; a line holds about sqrt(L) levels, so the line cost L^1.5.
  it('one line of distinct Lua levels, each closed, then a long tail', async () => {
    const make = (size) => {
      const levels = Math.round(Math.sqrt(size / 4));
      const eq = (k) => '='.repeat(k);
      const line = Array.from({ length: levels }, (_, k) => `[${eq(k)}[`).join(' ')
        + Array.from({ length: levels }, (_, k) => `]${eq(levels - 1 - k)}]`).join(' ') + 'x'.repeat(size / 2);
      const content = MARKER + line + '\n';
      return () => findConflictMarkers(content, 'a.lua');
    };
    const m = await measureGrowth(make, { sizes: [40000, 640000], maxEscalation: 1 });
    assert.ok(!m.notChecked && m.ratio < m.k ** 1.25, `x${m.k} input took x${m.ratio.toFixed(1)} time (limit x${(m.k ** 1.25).toFixed(1)})`);
  });

  it('CONTROL: the block above the openers is still found', () => {
    assert.strictEqual(findConflictMarkers(MARKER + '/* open\n'.repeat(50), 'script.sh').length, 1);
  });
});
