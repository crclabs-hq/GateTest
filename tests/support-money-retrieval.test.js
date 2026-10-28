// =============================================================================
// SUPPORT AGENT — a refund fact is not quoted merely through a synonym
// (fix/support-money-escapes). GT-F.13 made "finish" a synonym of "complete",
// so "does the scan finish offline" (scan + the borrowed "complete": two
// words, the coverage rule met) quoted refunds.scan-did-not-complete — the
// refund policy, at a question about neither money nor failure. A synonym
// that is not a money word no longer counts toward coverage, unless the
// question says the scan went wrong. No model call.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { retrieve } = require('../website/app/lib/support/facts');

describe('a refund fact is not quoted merely through a synonym', () => {
  const ids = (q) => retrieve(q).map(({ fact }) => fact.id);

  it('"finish" is "complete", but a question with no money word and no failure in it cites no refund fact', () => {
    for (const q of ['does the scan finish offline', 'does the scan finish quickly', 'does the scan finish in a docker container', 'will the scan finish on windows']) {
      assert.deepEqual(ids(q).filter((id) => id.startsWith('refunds.')), [], q);
    }
  });

  it('control: a scan that never finishes, or crashes, still reaches the did-not-complete fact', () => {
    for (const q of ['what if my scan never finishes', "what if a scan doesn't finish", 'What happens if my scan crashes?', 'my scan is stuck and will not finish']) {
      assert.ok(ids(q).includes('refunds.scan-did-not-complete'), q);
    }
  });

  it('control: a question that says "complete" itself, and the refund policy, are unchanged', () => {
    assert.ok(ids('what is your refund policy?').some((id) => id.startsWith('refunds.')));
    assert.ok(ids('what happens when a scan does not complete').includes('refunds.scan-did-not-complete'));
  });
});
