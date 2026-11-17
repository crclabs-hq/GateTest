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
const { assertNotSuperlinear } = require('./helpers/bounded-work');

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
};
const fileFor = (shape) => (shape.includes('HTML') || shape.includes('markup') ? 'page.html' : 'script.sh');

describe('syntax:conflict-marker — cost grows linearly with the file', () => {
  for (const [shape, body] of Object.entries(SHAPES)) {
    it(shape, async () => {
      await assertNotSuperlinear(assert, `conflict markers: ${shape}`, (n) => {
        const content = MARKER + body(n);
        return () => findConflictMarkers(content, fileFor(shape));
      }, { sizes: [1000, 8000] });
    });
  }

  it('CONTROL: the block above the openers is still found', () => {
    assert.strictEqual(findConflictMarkers(MARKER + '/* open\n'.repeat(50), 'script.sh').length, 1);
  });
});
