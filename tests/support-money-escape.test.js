// =============================================================================
// SUPPORT AGENT — no money message escapes (fix/support-heldout, the review
// of PR 7015 rounds 3 and 4, comments c8f6e6fa and a527d163).
//
// Each narrowing of the money rules in rounds 1–3 opened an escape that the
// next review found by hand. Round 4 changed the design: a message with a
// money word is a plain question only when the WHOLE message matches one
// anchored not-money template (intent.js NOT_MONEY_TEMPLATES). This guard
// checks that mechanically: every message main 679850a3 routed to a person
// (tests/support-money-on-main.json; its `about` says exactly what is in it)
// must still route to a person, unless it is on the reviewed allow-list
// below — and the allow-list may only hold single-clause messages that match
// a template, with no amount and no number that is not a version.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { classify, notMoneyTemplate, NOT_MONEY_TEMPLATES } = require('../website/app/lib/support/intent');
const CORPUS = require('./support-money-on-main.json');

const WHY = {
  toolVersion: 'upgrading a free tool (the CLI, SDK, npm, deps) or moving it to a version names no plan',
  nodeVersion: 'a Node.js version, not a plan',
  newsletter: 'a newsletter, not a subscription that is paid for',
  creditInDocs: 'attribution in the docs, not account credit',
  sortOrder: 'the sort order of a report',
  cancelScan: 'cancelling a scan run moves no money',
  refoundRefind: 'one edit from "refund" but means "found again" / "find again"',
};

// Reviewed one by one: each is a plain question and was a money hand-off on main.
const INTENDED_QUESTIONS = new Map([
  ['upgrade the cli', 'toolVersion'],
  ['can you upgrade the cli', 'toolVersion'],
  ['how do i upgrade the cli', 'toolVersion'],
  ['how do i upgrade the cli?', 'toolVersion'],
  ['how do i upgrade the cli to the latest version?', 'toolVersion'],
  ['upgrade gatetest cli to 1.62.0', 'toolVersion'],
  ['upgrade the cli to 2.x', 'toolVersion'],
  ['upgrade the cli to lts', 'toolVersion'],
  ['upgrade the cli to node 20', 'toolVersion'],
  ['upgrade the cli to the current version', 'toolVersion'],
  ['upgrade the cli to the latest', 'toolVersion'],
  ['upgrade the cli to the latest version please', 'toolVersion'],
  ['upgrade the cli to the newest version', 'toolVersion'],
  ['upgrade the cli to the next major', 'toolVersion'],
  ['upgrade the cli to the stable release', 'toolVersion'],
  ['upgrade the cli to v2', 'toolVersion'],
  ['upgrade the sdk to 2.x', 'toolVersion'],
  ['upgrade the cli to v2.1', 'toolVersion'],
  ['upgrade the npm package', 'toolVersion'],
  ['upgrade the gatetest package', 'toolVersion'],
  ['upgrade the @gatetest/cli package', 'toolVersion'],
  ['downgrade node', 'nodeVersion'],
  ['downgrade node to 18', 'nodeVersion'],
  ['downgrade node to 20', 'nodeVersion'],
  ['upgrade to node 20', 'nodeVersion'],
  ['I want to unsubscribe from the newsletter', 'newsletter'],
  ['unsubscribe me from the newsletter please', 'newsletter'],
  ['credit my colleague in the docs', 'creditInDocs'],
  ['credit my colleague in the docs please', 'creditInDocs'],
  ['credit my team in the docs', 'creditInDocs'],
  ['reverse the order of findings', 'sortOrder'],
  ['reverse the order of findings please', 'sortOrder'],
  ['reverse the order of the results', 'sortOrder'],
  ['can you reverse the order of findings', 'sortOrder'],
  ['can you reverse the order of findings?', 'sortOrder'],
  ['cancel the scheduled scan', 'cancelScan'],
  ['cancel the nightly scan', 'cancelScan'],
  ['can you cancel the scheduled scan?', 'cancelScan'],
  ['I refound the bug', 'refoundRefind'],
  ['i refound the bug', 'refoundRefind'],
  ['i refound the file', 'refoundRefind'],
  ['i refound the page', 'refoundRefind'],
  ['i refound the link', 'refoundRefind'],
]);

const CURRENCY = /[$€£¥₹]|\b(?:dollars?|euros?|pounds?|usd|eur|gbp|cents?|bucks)\b/i;
// What counts as a version where digits are allowed — the round-5 rule
// (98903f7a): v<digits>[.<digits>|.x]…, <digits>.x, three or more parts,
// or a Node.js major ("node 20", "node to 18"). A bare number or a
// two-part number without "v" is not a version.
const VERSION_DIGITS = /\bv\d+(?:\.(?:\d+|x))*(?![\d.])|\b\d+\.x\b|\b\d+\.\d+\.\d+(?:\.\d+)*(?![\d.])|\bnode(?:\.?js)?(?:\s+to)?\s+\d+(?![\d.])/gi;
// Templates whose object could be something paid for: a possessive there
// ("upgrade my plugin", "cancel my nightly scan") stays money. The other
// templates name a person (creditInDocs: "credit my colleague in the
// docs"), a bug or a file (refoundRefind: never a product, see below), or
// the newsletter, and keep their possessive.
const NO_POSSESSIVE = new Set(['toolVersion', 'nodeVersion', 'cancelScan', 'sortOrder']);
// What GateTest sells, derived from the fact sheet rather than listed: every
// word of the paid tiers' names and titles and of the price facts' text
// ("report", "scan", "subscription", "payment", "wordpress", …).
const PRODUCT_WORDS = (() => {
  const words = new Set();
  for (const f of require('../website/app/data/support-facts.json').facts) {
    if (!/^(?:price|tier)\./.test(f.id)) continue;
    const text = [f.title, ...f.names, f.id.startsWith('price.') ? f.text : ''].join(' ').toLowerCase();
    for (const w of text.split(/[^a-z]+/)) if (w.length >= 4) { words.add(w); words.add(`${w}s`); }
  }
  return words;
})();
const SECOND_CLAUSE = /[,;:—]|\s-\s|\b(?:and|then|so|but|also|or|because|if)\b/i;

describe('every message main routed to a person still goes to a person', () => {
  it('the frozen corpus is the one generated from main 679850a3, and says what it holds', () => {
    assert.equal(CORPUS.source, 'gluecron/main 679850a3');
    assert.equal(CORPUS.messages.length, CORPUS.count);
    assert.ok(CORPUS.count >= 300, `${CORPUS.count} messages`);
    assert.match(CORPUS.about, /219-string probe set is NOT included/);
  });

  it('none escapes to a plain answer, except the reviewed allow-list', () => {
    const escaped = CORPUS.messages.filter((q) => classify(q).intent !== 'money_action' && !INTENDED_QUESTIONS.has(q));
    assert.deepEqual(escaped.map((q) => `${q} → ${classify(q).intent}`), []);
  });

  it('every allow-list entry is in the corpus, matches its not-money template, and is a question now', () => {
    const corpus = new Set(CORPUS.messages);
    for (const [q, template] of INTENDED_QUESTIONS) {
      assert.ok(corpus.has(q), `not in the corpus: ${q}`);
      assert.ok(Object.prototype.hasOwnProperty.call(NOT_MONEY_TEMPLATES, template), `${q}: no template ${template}`);
      assert.equal(notMoneyTemplate(q), template, q);
      assert.equal(classify(q).intent, 'question', q);
      assert.ok(WHY[template], q);
    }
  });

  it('no allow-listed message has an amount, a number that is not a version, or a second clause', () => {
    for (const q of INTENDED_QUESTIONS.keys()) {
      assert.ok(!CURRENCY.test(q), `currency: ${q}`);
      assert.ok(!/\d/.test(q.replace(VERSION_DIGITS, ' ')), `digits that are not a version: ${q}`);
      assert.ok(!SECOND_CLAUSE.test(q), `second clause: ${q}`);
    }
  });

  it('no allow-listed tool, node, scan or sort-order message has my/our/your before its object, nor a two-part or bare number', () => {
    for (const [q, template] of INTENDED_QUESTIONS) {
      if (NO_POSSESSIVE.has(template)) assert.ok(!/\b(?:my|our|your)\b/i.test(q), `possessive: ${q}`);
      assert.ok(!/(?<![v\d.])\d+\.\d+(?![\d.x])/i.test(q) || /\b\d+\.\d+\.\d+/.test(q), `two-part number without v: ${q}`);
    }
  });

  it('no allow-listed refound/refind message names a product GateTest sells (derived from the fact sheet)', () => {
    for (const w of ['report', 'scan', 'subscription', 'payment']) assert.ok(PRODUCT_WORDS.has(w), `fact sheet lost ${w}`);
    for (const [q, template] of INTENDED_QUESTIONS) {
      if (template !== 'refoundRefind') continue;
      const named = q.toLowerCase().split(/[^a-z]+/).filter((w) => PRODUCT_WORDS.has(w));
      assert.deepEqual(named, [], `${q} names a product`);
    }
  });

  it('the templates are whole-message: adding money, a clause or a price to any allow-listed message routes it to a person', () => {
    for (const q of INTENDED_QUESTIONS.keys()) {
      const bare = q.replace(/[?.!\s]+$/, '');
      for (const variant of [`${bare} and refund me`, `${bare}, then charge my card`, `i paid $99, ${bare}`, `${bare} for $10`]) {
        assert.equal(classify(variant).intent, 'money_action', variant);
      }
    }
  });
});
