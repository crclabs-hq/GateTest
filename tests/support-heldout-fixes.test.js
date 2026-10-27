// =============================================================================
// SUPPORT AGENT — precision fixes from the independent review of PR 7011
// (comment fcc10bc8), fix/support-heldout. Written red first on
// gluecron/main 679850a3:
//   (1) a wrong fact quoted with confidence is worse than "can't answer":
//       a question that names a subject the chosen facts never mention
//       gets the can't-answer line
//   (2) a word one edit from a money stem, or a money verb acting on
//       something that is not paid for, is not a money action — and every
//       money action pinned before still is
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { retrieve } = require('../website/app/lib/support/facts');
const { classify } = require('../website/app/lib/support/intent');
const { handleChat } = require('../website/app/lib/support/chat-handler');
const { COPY } = require('../website/app/lib/support/copy');

const ids = (q) => retrieve(q).map(({ fact }) => fact.id);

async function statelessReply(message) {
  const r = await handleChat({
    body: { message }, session: null, clientIp: () => '203.0.113.9', env: {},
    getSql: () => { throw new Error('the flag-off path must not open the database'); },
    statelessLimiter: { check: async () => ({ allowed: true }) },
  });
  assert.equal(r.status, 200);
  return r.body;
}

describe('(1) no wrong fact quoted with confidence', () => {
  // [question, the wrong fact main quoted]
  const wrong = [
    ['is wordpress free', 'refunds.free-cli-tool'], // the WordPress report costs US$19
    ['what is the duration of a scan', 'refunds.scan-did-not-complete'], // "long-term" in the policy
    ['effective date of the privacy policy', 'refunds.effective'], // the REFUND policy's date
  ];
  for (const [q, was] of wrong) {
    it(`${JSON.stringify(q)}: handed to a person (default-deny), not ${was}`, async () => {
      assert.deepEqual(ids(q), []);
      const body = await statelessReply(q);
      assert.equal(body.text.split('\n')[0], COPY.notUnderstood, body.text);
      assert.equal(body.handoff.reason, 'not_understood');
      assert.deepEqual(body.citations, []);
    });
  }

  // The rule needs the subject to be named AND missing: these keep their facts.
  const kept = [
    ['WordPress health check price', 'price.wp_health'],
    ['Is the CLI free?', 'refunds.free-cli-tool'],
    ['difference between quick scan and full scan', 'tier.quick'],
    ['difference between quick scan and full scan', 'tier.full'],
    ['How long does a sign-in last?', 'session.length'],
    ['How long does the AI provider keep my data?', 'privacy.ai_retention'],
    ['Do you run my code on your servers?', 'privacy.hosted_unsafe_modules'],
    ['privacy policy', 'legal.pages'],
  ];
  for (const [q, id] of kept) {
    it(`${JSON.stringify(q)} → ${id}`, () => assert.ok(ids(q).includes(id), `${q} → ${ids(q).join(', ')}`));
  }

  it('a sales question still quotes the sales status beside the tier it names', async () => {
    const r = await handleChat({
      body: { message: 'Can I buy a Full Scan today?' }, session: null, clientIp: () => '203.0.113.9', env: { GATETEST_SALES_PAUSED: '1' },
      getSql: () => { throw new Error('no database'); }, statelessLimiter: { check: async () => ({ allowed: true }) },
    });
    assert.ok(r.body.citations.some((c) => c.id === 'runtime.sales'), JSON.stringify(r.body.citations));
  });
});

describe('(2) money routing: a money word needs money', () => {
  const notMoney = [
    // one edit from a money stem, with no money in the message
    'I refound the bug',
    // a money verb acting on something not paid for
    'can you cancel the scheduled scan?',
    'cancel the nightly scan',
    'upgrade the cli',
    'downgrade node',
    'upgrade to node 20',
    'unsubscribe from the newsletter',
    'I want to unsubscribe from the newsletter',
    'credit my team in the docs',
    'reverse the order of findings',
    'can you reverse the order of findings?',
  ];
  for (const q of notMoney) it(`question: ${JSON.stringify(q)}`, () => assert.equal(classify(q).intent, 'question'));

  const money = [
    // misspelt, with money in the message, as a noun, or as the whole request
    'can i get a rfeund for my scan',
    'refind my $99',
    'pls refnud',
    'refudn please',
    'can i get a rfeund',
    'i want a reufnd',
    'canecl my plan',
    'downgarde me',
    'downgarde please',
    // the verb acts on something paid for, a person, or nothing
    'upgrade me to forensic',
    'upgrade the cli to the pro plan',
    'can you credit my account',
    'reverse the charge on my card',
    'unsubscribe me from continuous',
    'unsubscribe me',
    'unsubscribe',
    'i want to upgrade',
    'how do I upgrade my plan',
    'cancel my scan subscription',
    'cancel the $49 plan',
    'please cancel my continuous subscription',
    'return my order',
  ];
  for (const q of money) it(`money_action: ${JSON.stringify(q)}`, () => assert.equal(classify(q).intent, 'money_action'));

  // The review of PR 7015 (comment 8f386748): each reached a person on main
  // 679850a3 and was lost by a rule that made a money verb safe unless its
  // object was on a list of paid-for things. The rule now fails safe: only
  // an object on an explicit list of NON-money things makes the verb safe.
  const regressed = [
    'reverse the transaction',
    'reverse my transaction',
    'reverse the transaction please',
    'credit the difference',
    'credit back the difference',
    'please credit the amount',
    'upgrade to enterprise',
    'downgrade to free',
    'upgrade my organisation',
    'upgrade our workspace',
  ];
  for (const q of regressed) it(`must route to a person: ${JSON.stringify(q)}`, () => assert.equal(classify(q).intent, 'money_action'));

  // The review of PR 7015 again (comment e9333712): each reached a person on
  // main and was lost when a non-money object ("the cli") made the verb safe
  // whatever followed it. Now only nothing, or a version ("to the latest",
  // "to v2", "to node 20"), may follow; ambiguous money stays money.
  const regressed2 = [
    'upgrade the cli to the full suite',
    'upgrade the cli to full',
    'downgrade the cli to quick',
    'upgrade the cli to scan+fix',
    'downgrade the cli to the free version',
    'upgrade the cli to the business version',
    'upgrade the sdk to the team edition',
    'downgrade npm to the starter',
    'upgrade the plugin to wp health',
    'reverse the order of the charges',
    // open items wrong on main, closed by the same reverse-a-charge rule
    'reverse the refund',
    'reverse my $29 purchase',
  ];
  // Round 3 (comment c8f6e6fa): money said BEFORE the verb.
  regressed2.push(
    'i want the pro plan, upgrade the cli',
    'i paid for nuclear so upgrade the cli',
    'on my paid plan, upgrade the cli',
    'my subscription: downgrade the plugin',
  );
  // Round 4 (comment a527d163): the design changed. A message with a money
  // word is a plain question only when the WHOLE message is one anchored
  // not-money template (intent.js NOT_MONEY_TEMPLATES); anything else gets
  // main's money rules. Each of these escaped on 1029fafc.
  regressed2.push(
    // a cancelled scan with money after it
    'cancel the nightly scan and refund it',
    'cancel the scheduled scan and refund',
    'cancel the scheduled scan and the charge',
    'can you cancel the scheduled scan and the charge?',
    // money said in other words, or a number that is not a version
    "I'll pay, upgrade the cli",
    'I want to pay more, upgrade the cli',
    "i'm paying 49 euros, upgrade the cli",
    'my company pays for it - upgrade the cli',
    'we bought gatetest last week, upgrade the cli',
    'i bought the wordpress report, upgrade the cli',
    'take my cash and upgrade the cli',
    "i'm on the business package, upgrade the cli",
    'bump my level and upgrade the cli',
    'i was invoiced, downgrade node',
    'i paid €99 — reverse the order of findings',
    'upgrade the cli to 99',
    'upgrade the cli to 49.00',
    // already wrong on main: a money verb at the start of a later clause
    'stop the scan and refund it',
    'cancel the scan and refund the $29',
    'kill the scan and refund',
    'the scan failed so refund it',
    // also wrong on main: a money verb after "please", mid-message
    'for $49 a month please upgrade the cli',
    // round 5 (comment 98903f7a): a price read as a version
    'upgrade the cli to 9.99',
    'upgrade the cli to 1.99',
    'upgrade the cli to 2.49',
    'upgrade the cli to 4.9',
    'upgrade the cli to 49.5',
    'upgrade the cli to 49.0',
    'upgrade the sdk to 0.99',
    // a two-part number without "v" is ambiguous, and ambiguous money stays money
    'upgrade the cli to 1.62',
    // "package" is everyday wording for a pricing plan
    'upgrade my package',
    'upgrade our package',
    'can i upgrade my package?',
    'downgrade my package please',
    'upgrade the package',
    // a possessive object may be what is paid for
    'upgrade my plugin',
    'upgrade my cli',
    'cancel my nightly scan',
    // round 6 (comment 7bd0665a): GateTest sells reports, so "refind" or
    // "refound" a report may be a refund request
    'please refind my last report',
    'please refind the report',
    'refind my report',
    'i refound the report',
    'we refound my last report',
    'refind my last report please',
  );
  for (const q of regressed2) it(`must route to a person: ${JSON.stringify(q)}`, () => assert.equal(classify(q).intent, 'money_action'));

  const versions = [
    // the round-4 template cases
    'how do i upgrade the cli to the latest version?',
    'downgrade node to 18',
    'unsubscribe me from the newsletter please',
    'credit my colleague in the docs please',
    'reverse the order of findings please',
    'cancel the scheduled scan',
    // round 5: qualified packages and v-prefixed versions
    'upgrade the npm package',
    'upgrade the gatetest package',
    'upgrade the @gatetest/cli package',
    'upgrade the cli to v2.1',
    // round 6: refound/refind of something GateTest does not sell
    'i refound the bug',
    'i refound the file',
    'i refound the page',
    'i refound the link',
    'upgrade the cli to the latest',
    'upgrade the cli to the newest version',
    'upgrade the cli to v2',
    'upgrade the sdk to 2.x',
    'upgrade to node 20',
    'downgrade node to 20',
  ];
  for (const q of versions) it(`question (a version): ${JSON.stringify(q)}`, () => assert.equal(classify(q).intent, 'question'));
});

describe('(3) "refundable" is a refund question', () => {
  const { terms } = require('../website/app/lib/support/facts');
  it('folds to the term the refund facts use', () => {
    assert.deepEqual(terms('refundable'), ['refund']);
    assert.deepEqual(terms('non-refundable'), ['non', 'refund']);
  });
  it('"what is not refundable" quotes what is not grounds for a refund', () => {
    assert.ok(ids('what is not refundable').includes('refunds.not-grounds-for-refund'), ids('what is not refundable').join(', '));
  });
});
