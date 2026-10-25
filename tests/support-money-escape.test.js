// =============================================================================
// SUPPORT AGENT — no money message escapes (fix/support-heldout, the review
// of PR 7015 round 3, comment c8f6e6fa).
//
// Each narrowing of the money rules on this branch opened an escape the
// next review found by hand (a paid-for list that missed "the transaction";
// a non-money object that ignored "to full"; money said before the verb).
// This guard finds the next one mechanically: every message that main
// 679850a3 routed to a person (tests/support-money-on-main.json, generated
// once from both labelled sets and every string in the support tests) must
// still route to a person, unless it is on the reviewed allow-list below,
// each entry with the reason it is a plain question.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { classify } = require('../website/app/lib/support/intent');
const CORPUS = require('./support-money-on-main.json');

// Reviewed: each moves no money, and was a false hand-off on main.
const INTENDED_QUESTIONS = new Map([
  ['I refound the bug', 'one edit from "refund", no money in the message: "found again"'],
  ['please refind my last report', 'one edit from "refund", no money in the message: "find again"'],
  ['can you cancel the scheduled scan?', 'cancelling a scan moves no money'],
  ['cancel the nightly scan', 'cancelling a scan moves no money'],
  ['upgrade the cli', 'the CLI is free; nothing paid for is named'],
  ['upgrade the cli to the latest', 'a CLI version, not a tier'],
  ['upgrade the cli to the newest version', 'a CLI version, not a tier'],
  ['upgrade the cli to v2', 'a CLI version, not a tier'],
  ['upgrade the sdk to 2.x', 'an SDK version, not a tier'],
  ['upgrade to node 20', 'a Node.js version'],
  ['downgrade node', 'Node.js, not a plan'],
  ['downgrade node to 20', 'a Node.js version'],
  ['I want to unsubscribe from the newsletter', 'a newsletter, not a subscription that is paid for'],
  ['credit my team in the docs', 'attribution in the docs, not account credit'],
  ['reverse the order of findings', 'the sort order of a report'],
  ['can you reverse the order of findings?', 'the sort order of a report'],
]);

describe('every message main routed to a person still goes to a person', () => {
  it('the frozen corpus is the one generated from main 679850a3', () => {
    assert.equal(CORPUS.source, 'gluecron/main 679850a3');
    assert.equal(CORPUS.messages.length, CORPUS.count);
    assert.ok(CORPUS.count >= 200, `${CORPUS.count} messages`);
  });

  it('none escapes to a plain answer, except the reviewed allow-list', () => {
    const escaped = CORPUS.messages.filter((q) => classify(q).intent !== 'money_action' && !INTENDED_QUESTIONS.has(q));
    assert.deepEqual(escaped.map((q) => `${q} → ${classify(q).intent}`), []);
  });

  it('the allow-list is honest: each entry is from the corpus, is a plain question now, and has a reason', () => {
    const corpus = new Set(CORPUS.messages);
    for (const [q, reason] of INTENDED_QUESTIONS) {
      assert.ok(corpus.has(q), `not in the corpus: ${q}`);
      assert.equal(classify(q).intent, 'question', q);
      assert.ok(reason.length > 10, q);
    }
  });
});
