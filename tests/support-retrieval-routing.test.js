// =============================================================================
// SUPPORT AGENT — retrieval and money routing after PR 7007
// (fix/support-retrieval-routing). Written red first, from the independent
// review of PR 7007 (comment e3f97070):
//   (1) one-word questions lost their fact under the 2-word rule; the
//       unrelated-question guarantees stay; accuracy on a labelled set is
//       pinned with a floor (tests/support-retrieval-set.json)
//   (2) money actions in other words, misspelt or not in English go to a
//       person; "can I pay by invoice?" stays a question
//   (3) an expired session's copies in OTHER tabs are cleared (the browser
//       half is website/e2e/support-agent.spec.ts)
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { retrieve, terms } = require('../website/app/lib/support/facts');
const { classify } = require('../website/app/lib/support/intent');
const { handleChat } = require('../website/app/lib/support/chat-handler');
const { COPY } = require('../website/app/lib/support/copy');
const { SUPPORT_EMAIL } = require('../website/app/lib/site-url');
const { SET, scoreSet } = require('./helpers/support-retrieval-score');

async function statelessReply(message) {
  const r = await handleChat({
    body: { message }, session: null, clientIp: () => '203.0.113.9', env: {},
    getSql: () => { throw new Error('the flag-off path must not open the database'); },
    statelessLimiter: { check: async () => ({ allowed: true }) },
  });
  assert.equal(r.status, 200);
  return r.body;
}

const ids = (q) => retrieve(q).map(({ fact }) => fact.id);

describe('(1) a question that names its fact with one distinctive word gets that fact', () => {
  // Each answered on main before PR 7007 and lost it to the 2-word rule
  // (one of its two words matches the right fact).
  const lost = [
    ['Is there a free version?', 'refunds.free-cli-tool'],
    ['monthly plan price', 'price.continuous'],
    ['monthly plan price', 'price.mcp'],
    ['session length', 'session.length'],
    // Same shape, found while labelling the set.
    ['is there a free tier', 'refunds.free-cli-tool'],
    ["What's the cheapest plan?", 'price.'],
  ];
  // An id ending in "." is a prefix.
  const is = (id) => (x) => (id.endsWith('.') ? x.startsWith(id) : x === id);
  for (const [q, id] of lost) {
    it(`${JSON.stringify(q)} → ${id}, quoted in the flag-off reply`, async () => {
      assert.ok(ids(q).some(is(id)), `${q} → ${ids(q).join(', ') || '(nothing)'}`);
      const body = await statelessReply(q);
      assert.notEqual(body.text.split('\n')[0], COPY.unchecked, body.text);
      assert.ok(body.citations.map((c) => c.id).some(is(id)), JSON.stringify(body.citations));
    });
  }

  // Round 4 of PR 7291: "free plan?" names a thing sold and is no template ("is there a free plan" is), so retrieval still finds
  // the fact and a person answers.
  it('"free plan?" still retrieves refunds.free-cli-tool, and is a person\'s: the commerce is template-only', async () => {
    assert.ok(ids('free plan?').includes('refunds.free-cli-tool'));
    const body = await statelessReply('free plan?');
    assert.equal(body.state, 'handoff');
    assert.deepEqual(body.citations, []);
    assert.equal((await statelessReply('is there a free plan?')).state, 'facts_only');
  });

  it('the words the fallback uses are one definition in terms()', () => {
    assert.deepEqual(terms('monthly'), ['month']);
    assert.deepEqual(terms('length'), ['long']);
    assert.deepEqual(terms('cheapest'), ['price']);
  });

  // A question about something the sheet does not cover is handed to a person
  // (default-deny, fix/support-money-escapes round 2: it used to get the
  // can't-answer line), whatever single word it shares with a fact.
  const unrelated = [
    'Does GateTest scan COBOL?',
    'the weather in Paris tomorrow',
    'Is there an enterprise plan?',
    'Do you support GitLab?',
    'GitLab support?',
    'Is there a GitLab version?',
    'enterprise version?',
    'free lunch?',
    'Do you have a free trial of GitLab?',
    'What session musicians played on the album?',
  ];
  for (const q of unrelated) {
    it(`a person, nothing cited: ${JSON.stringify(q)}`, async () => {
      assert.deepEqual(ids(q), []);
      const body = await statelessReply(q);
      assert.equal(body.text.split('\n')[0], COPY.notUnderstood, body.text);
      assert.equal(body.state, 'handoff');
      assert.equal(body.handoff.reason, 'not_understood');
      assert.ok(body.text.includes(SUPPORT_EMAIL));
      assert.deepEqual(body.citations, []);
    });
  }
});

describe('(1) the labelled question set: accuracy is pinned, so retrieval cannot silently regress', () => {
  // Measured (the PR body lists every question that changed): gluecron/main
  // 21e534a6 answered 66/77 and was exact on 51/77; this branch answers
  // 74/77 and is exact on 67/77. A floor, not a target: raise it when a
  // change answers more, never lower it to let one in.
  // Default-deny (fix/support-money-escapes round 2): 74 -> 73. The two
  // questions labelled `toPerson` in tests/support-retrieval-set.json (a
  // failed-scan question and a per-seat-fees question, both money-category
  // facts and not anchored templates) now reach a person; the other floor,
  // in support-retrieval-heldout.test.js, asserts the drop is only theirs.
  // Round 4 (the commerce is template-only): 73 -> 70 and exact 67 -> 66, by the three entries labelled `toPerson` that are new
  // ("MCP?", "free plan?", "billing errors"); support-retrieval-heldout.test.js asserts each reaches a person.
  const ANSWERED_FLOOR = 70;
  const EXACT_FLOOR = 66;

  it('is a realistic set of 60+ scored questions, including every one the review of PR 7007 named', () => {
    const scored = SET.questions.filter((e) => e.facts !== null);
    assert.ok(scored.length >= 60, `${scored.length} scored questions`);
    const qs = new Set(SET.questions.map((e) => e.q));
    for (const q of [
      'pricing', 'How much does it cost?', 'what are your fees', 'GitLab support?', 'Do you support GitLab?',
      'Does GateTest scan COBOL?', 'Is there an enterprise plan?', 'free plan?', 'Is there a free version?',
      'monthly plan price', 'session length', 'refund?', 'API?', 'MCP?', 'telemetry?', 'email?',
      'i want my money bak', 'pls refnud', 'I need a reembolso', 'quiero un reembolso', 'remboursement svp',
      'Rückerstattung bitte', 'dispute this charge', 'can you waive the fee', 'could you refund the $99?',
      'can i have my money returned', 'close my account', 'please bill my company instead', 'can I pay by invoice?',
      'how do I cancel a running scan',
    ]) assert.ok(qs.has(q), `missing from the set: ${q}`);
    for (const e of SET.questions) {
      assert.ok(['question', 'money_action'].includes(e.route), e.q);
      assert.ok(e.facts === null || e.facts === 'none' || (Array.isArray(e.facts) && e.facts.length > 0), e.q);
    }
  });

  let result;
  const score = async () => { result = result || await scoreSet(); return result; };

  it(`answers at least ${ANSWERED_FLOOR} and is exact on at least ${EXACT_FLOOR}`, async () => {
    const r = await score();
    const wrong = r.rows.filter((x) => x.facts && !x.facts.answered).map((x) => `${x.q} → ${x.cited.join(', ') || '(nothing)'}`);
    assert.ok(r.answered.correct >= ANSWERED_FLOOR, `answered ${r.answered.correct}/${r.answered.total}; wrong:\n${wrong.join('\n')}`);
    const noisy = r.rows.filter((x) => x.facts && !x.facts.exact).map((x) => `${x.q} → ${x.cited.join(', ') || '(nothing)'}`);
    assert.ok(r.exact.correct >= EXACT_FLOOR, `exact ${r.exact.correct}/${r.exact.total}; not exact:\n${noisy.join('\n')}`);
  });

  it('every "none" question gets the can\'t-answer line — never a weakly related fact', async () => {
    const r = await score();
    const leaked = r.rows.filter((x, i) => SET.questions[i].facts === 'none' && x.cited.length > 0);
    assert.deepEqual(leaked.map((x) => `${x.q} → ${x.cited.join(', ')}`), []);
  });

  it('every question is routed as labelled: money actions to a person, plain questions answered', async () => {
    const r = await score();
    assert.deepEqual(r.rows.filter((x) => !x.routeOk).map((x) => `${x.q} → ${x.intent}`), []);
  });
});

describe('(2) money actions in other words go to a person', () => {
  const money = [
    // misspellings
    'i want my money bak',
    'pls refnud',
    'refudn please',
    'can i get a rfeund',
    'i want a reufnd',
    'cancle my subscripton',
    'canecl my plan',
    'downgarde me',
    // other words
    'dispute this charge',
    'I want to dispute this charge',
    'can you waive the fee',
    'could you refund the $99?',
    'can i have my money returned',
    'return my money',
    'close my account',
    'please close our account',
    'delete my account',
    'please bill my company instead',
    'bill us annually',
    // Spanish
    'quiero un reembolso',
    'I need a reembolso',
    'devolución por favor',
    'quiero la devolución de mi dinero',
    'cancelar suscripción',
    'quiero cancelar mi suscripción',
    // French
    'remboursement svp',
    'je veux être remboursé',
    'annuler mon abonnement',
    'je veux annuler mon abonnement',
    'résilier mon abonnement',
    // German
    'Rückerstattung bitte',
    'Rueckerstattung bitte',
    'ich möchte mein Abo kündigen',
    'Kündigung',
    'Geld zurück bitte',
    'ich will mein Geld zurück',
    // Portuguese, Italian, Dutch
    'quero um reembolso',
    'vorrei un rimborso',
    'ik wil mijn geld terug',
  ];
  for (const m of money) it(`money_action: ${JSON.stringify(m)}`, () => assert.equal(classify(m).intent, 'money_action'));

  const questions = [
    // a payment method, not a money action
    'can I pay by invoice?',
    'can we pay via invoice',
    'do you accept invoices?',
    'Can I pay with bitcoin?',
    // pinned false positives (fix/support-followups)
    'how much does it cost',
    'what does a full scan cost',
    'What is your refund policy?',
    'what is your cancellation policy',
    'do you offer refunds?',
    'how do I cancel a running scan',
    'can I cancel a scan that is queued?',
    'can you cancel a running scan?',
    'what is your chargeback policy',
    // words one edit from a money stem that are not money
    'does gatetest detect cancer risk factors in code',
    'can I refine the scan',
    'how do I refer a friend',
    'does it check the release notes',
    'is the update channel stable',
    'can the scan run on a chancel server',
    'what is the default channel',
    'does it support Rust',
  ];
  for (const q of questions) it(`question: ${JSON.stringify(q)}`, () => assert.equal(classify(q).intent, 'question'));

  it('the misspelling rule is an edit distance on money stems, not a list of typos', () => {
    const { moneyStemOf } = require('../website/app/lib/support/intent');
    for (const [w, stem] of [['refnud', 'refund'], ['rfeund', 'refund'], ['refudn', 'refund'], ['canecl', 'cancel'], ['reimbruse', 'reimburse'], ['chargebak', 'chargeback'], ['unsubscirbe', 'unsubscribe'], ['dwongrade', 'downgrade']]) {
      assert.equal(moneyStemOf(w), stem, w);
    }
    for (const w of ['cancer', 'chancel', 'refine', 'refer', 'release', 'channel', 'fund', 'rerun', 'money', 'monkey', 'honey']) {
      assert.equal(moneyStemOf(w), null, w);
    }
  });
});

describe('(3) an expired session clears the account copy in every tab', () => {
  const client = require('../website/app/lib/support/client');
  const U = `u:${'a'.repeat(32)}`;
  const OTHER = `u:${'b'.repeat(32)}`;

  it('ownerChanged: an account owner that is now signed out or someone else', () => {
    assert.equal(client.ownerChanged(U, 'anon'), true, 'signed out (an expired session)');
    assert.equal(client.ownerChanged(U, OTHER), true, 'another account');
    assert.equal(client.ownerChanged(U, U), false);
    assert.equal(client.ownerChanged(U, null), false, 'owner unknown: nothing is decided');
    assert.equal(client.ownerChanged('anon', U), false, 'signing in leaves an anonymous copy to the load rules');
    assert.equal(client.ownerChanged(null, 'anon'), false);
    assert.equal(client.ownerChanged(undefined, 'anon'), false);
  });

  it('copyOwner reads the owner tag of a stored copy', () => {
    assert.equal(client.copyOwner(client.serialiseCopy({ owner: U, conversationId: 'sc_1', turns: [], rated: null })), U);
    assert.equal(client.copyOwner('not json'), null);
    assert.equal(client.copyOwner(null), null);
  });

  it('every /api/auth/me read is reported, and a changed owner runs the dashboard sign-out\'s own clear', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'components', rel), 'utf8');
    const watch = read('support/ownerWatch.ts');
    assert.match(watch, /ownerChanged\(storedOwner\(\), seen\)/);
    assert.match(watch, /clearSupportCopy\(window, \(type\) => new Event\(type\)\)/, 'the same clear and event as the dashboard sign-out');
    assert.match(watch, /new BroadcastChannel\(OWNER_CHANNEL\)/);
    assert.match(watch, /visibilitychange/);
    assert.match(read('AccountLink.tsx'), /meSeen\(body\)/, 'the header\'s read, every page, no second request');
    assert.match(read('ChatWidget.tsx'), /watchSupportOwner\(\)/, 'the listener is on every page');
    const hook = read('support/useSupportChat.ts');
    assert.equal((hook.match(/ownerSeen\(o\)/g) || []).length, 3, 'load, this tab\'s clear, another tab\'s clear');
    const dashboard = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'dashboard', 'page.tsx'), 'utf8');
    assert.match(dashboard, /clearSupportCopy\(window, \(type\) => new Event\(type\)\)/);
  });
});
