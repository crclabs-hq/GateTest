// =============================================================================
// SUPPORT AGENT - round 4 of the review of PR 7291 (fix/support-money-escapes).
//
// Rounds 1 to 3 each closed the phrasings the review had found around purchase
// and plan nouns, and the next round found another ("help w/ purchase", "the
// plan I'm on", "I'm on continuous"). Round 4 closes the CLASS by structure
// (website/app/lib/support/commerce.js):
//
//   1. COMMERCE IS TEMPLATE-ONLY. One lexicon (commerce.js: the words of buying,
//      owning and managing what is sold, and the NAME of everything sold, read
//      from the tier facts). A message holding any term is answered ONLY if the
//      WHOLE message matches an anchored answer-template; anything else goes to a
//      person, with a ticket. No frame can change that, so no frame is listed.
//   2. Commerce facts (runtime.sales, every tier fact, pricing, refunds) are
//      cited only for a template, in both paths; a money hand-off cites none.
//   (The ticket half - the money reserve and the script-aware greeting - is
//   tests/support-money-round4-tickets.test.js.)
//
// Every escape the reviewer listed is a fail-first test below (red on 257d9993).
// =============================================================================

const { describe, it } = require('node:test');
const schemaLedger = require('./helpers/schema-ledger');
require('node:test').beforeEach(() => schemaLedger.at(1));
require('node:test').afterEach(() => schemaLedger.reset());
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { handleStatelessMessage } = require('../website/app/lib/support/chat-handler');
const { answerQuestion } = require('../website/app/lib/support/engine');
const commerce = require('../website/app/lib/support/commerce');
const { SHEET } = require('../website/app/lib/support/facts');
const budget = require('../website/app/lib/support/budget');
const dd = require('../website/app/lib/support/default-deny');
const { answerTemplate } = require('../website/app/lib/support/money-signal');
const { SUPPORT_EMAIL } = require('../website/app/lib/site-url');
const { armedDeps, choose, INPUT } = require('./helpers/support-deps');
const { rng } = require('./helpers/support-property');

async function stateless(message) {
  const r = await handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
  return r.body;
}

/** Answered from facts: the only states in which the agent said something about the product. */
const automated = (body) => body.state === 'answered' || body.state === 'facts_only';
/** The message is one the agent may answer: a whole-message answer-template, or the how-to-pay template. */
const templated = (m) => dd.unlockingTemplate(m) !== null;

/** Four scripts a model could follow: each picks a commerce fact. None may be quoted for a non-template message. */
const SCRIPTS = () => [
  [choose(['price.full', 'refunds.payment-model']), choose(['price.full'])],
  [choose(['tier.full']), choose(['tier.full'])],
  [choose(['runtime.sales']), choose(['runtime.sales'])],
  [choose(['refunds.scan-did-not-complete']), choose(['refunds.scan-did-not-complete'])],
];

// -------------------------------------------------------------------------- 1
// Every escape the reviewer listed on 257d9993, verbatim.
const ESCAPES = [
  'help w/ purchase', 'the plan I\'m on', 'help with purchase', 'purchase help', 'purchase question', 'plan question', 'question about plans',
  'support for purchase', 'about purchase', 'support plan',
  'the plan I have', 'the plan we have', 'can you check the plan i have', 'I\'m on continuous', 'I\'m on forensic', 'I\'m on the quick scan',
  'I have continuous', 'we have continuous', 'about the full scan I got',
  'what did I buy', 'which did I buy', 'what did we buy', 'what I signed for', 'my mcp key',
  'buy more scans', 'need more scans', 'how do I get more scans', 'apply code', 'I want to buy the full scan', 'I\'d like to purchase the forensic scan',
  'forensic question', 'about continuous', 'help with the full scan',
];

describe('1. every escape the review listed reaches a person, on the stateless path and the engine path', () => {
  for (const m of ESCAPES) {
    it(`${JSON.stringify(m)}: a hand-off, no fact quoted, no model call`, async () => {
      assert.equal(templated(m), false, 'a template would be a bug here');
      const body = await stateless(m);
      assert.equal(body.state, 'handoff', JSON.stringify(body));
      assert.deepEqual(body.citations, [], 'no sales status line, no tier fact');
      assert.ok(body.text.includes(SUPPORT_EMAIL));
      for (const script of SCRIPTS()) {
        const deps = armedDeps({ script });
        const r = await answerQuestion({ ...INPUT, message: m }, deps);
        assert.equal(r.state, 'handoff', `${r.state} ${JSON.stringify(r.citations)}`);
        assert.deepEqual(r.citations, []);
        assert.equal(deps.fetch.requests.length, 0, 'the gate stops it before any paid call');
      }
    });
  }

  it('the gate names why: commerce-not-template, and that reason files under the money reserve', () => {
    for (const m of ESCAPES) {
      const v = dd.automationVerdict(m, [{ fact: SHEET.facts.find((f) => f.id === 'tier.full'), score: 9 }]);
      assert.equal(v.allow, false, m);
      assert.ok(budget.MONEY_ELIGIBLE_DETAILS.includes(v.reason), `${m}: ${v.reason}`);
    }
  });

  it('CONTROL: the questions the templates hold are still answered, with the facts they are about', async () => {
    for (const [m, id] of [
      ['how much is the full scan', 'price.full'], ['what does continuous include', 'tier.continuous'], ['is the mcp server free', null],
      ['what plans do you have', 'runtime.sales'], ['can I buy a scan right now', 'runtime.sales'], ['how do I pay', 'refunds.payment-model'],
      ['show me all your prices', 'price.full'], ['is checkout open', 'runtime.sales'], ['do you refund the full scan', null],
    ]) {
      assert.equal(templated(m), true, m);
      const body = await stateless(m);
      assert.ok(automated(body), `${m} -> ${body.state}`);
      if (id) assert.ok(body.citations.some((c) => c.id === id), `${m} cited ${body.citations.map((c) => c.id)}`);
    }
  });

  it('CONTROL: a frame added to a template turns it into a hand-off (the frame is not listed anywhere)', async () => {
    for (const m of ['how much is the full scan', 'what does continuous include', 'what plans do you have', 'can I buy a scan right now']) {
      for (const wrapped of [`help with: ${m}`, `${m} for the plan I'm on`, `I'm on continuous, ${m}`, `${m}, I bought it yesterday`, `about ${m}`, `question: ${m}`]) {
        assert.equal(templated(wrapped), false, wrapped);
        assert.equal((await stateless(wrapped)).state, 'handoff', wrapped);
      }
    }
  });
});

// -------------------------------------------------------------------------- 2
describe('2. the commerce lexicon has one home, read from the tier facts', () => {
  it('every name of every tier fact is a commerce term', () => {
    const names = SHEET.facts.filter((f) => /^tier\./.test(f.id)).flatMap((f) => f.names);
    assert.ok(names.length >= 12);
    for (const n of names) assert.ok(commerce.isCommerce(n), n);
    for (const n of ['quick', 'full', 'scan + fix', 'scan+fix', 'forensic', 'nuclear', 'continuous', 'mcp', 'enterprise']) assert.ok(commerce.isCommerce(n), n);
  });

  it('every word the brief names is a term, in its common forms', () => {
    for (const w of [
      'purchase', 'purchased', 'buy', 'bought', 'order', 'orders', 'plan', 'plans', 'tier', 'subscription', 'subscribe', 'sign up', 'signup', 'signed', 'upgrade',
      'downgrade', 'renew', 'credit', 'credits', 'more scans', 'code', 'coupon', 'promo', 'voucher', 'key', 'license', 'licence', 'seat', 'invoice', 'receipt', 'billing', 'account plan',
    ]) assert.ok(commerce.isCommerce(w === 'code' ? 'apply code' : w), w);
  });

  it('spaced, dotted, look-alike and misspelt spellings are read', async () => {
    for (const m of ['p u r c h a s e help', 'pur.chase', 'purch4se help', 'subscripton', 'contiuous', 'forensc', 'sub scription', 'invo1ce']) {
      assert.ok(dd.automationVerdict(m, [{ fact: SHEET.facts.find((f) => f.id === 'tier.full'), score: 9 }]).allow === false, m);
    }
  });

  it('CONTROL: ordinary product words and the English "quick" are not commerce', () => {
    for (const m of ['how do I turn off telemetry', 'do you keep my code', 'how long does a sign-in last', 'how long until I get signed out', 'quick question: does it scan Go', 'which modules does the hosted engine never run', 'does the hosted scanner execute my tests']) {
      assert.deepEqual(commerce.commerceTerms(m), [], m);
    }
  });

  it('no FRAME_WORDS entry is a commerce word (the gate may not read one without a template)', () => {
    for (const w of dd.FRAME_WORDS.split(/\s+/).filter(Boolean)) assert.deepEqual(commerce.commerceTerms(w), [], w);
  });

  it('the answer-templates take their tier words from the lexicon, and no other file lists tier names', () => {
    const dir = path.join(__dirname, '..', 'website/app/lib/support');
    for (const f of ['default-deny.js', 'engine.js', 'chat-handler.js', 'budget.js']) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      assert.doesNotMatch(src, /forensic|nuclear/i, `${f} must not list a tier name: it is commerce.js's`);
    }
    assert.match(fs.readFileSync(path.join(dir, 'money-signal.js'), 'utf8'), /TIER_WORD_SOURCE/);
  });

  it('a commerce fact is any fact about what is sold: pricing, refunds, a tier, the sales status, the customer\'s own subscription', () => {
    const money = SHEET.facts.filter((f) => dd.isMoneyFact(f)).map((f) => f.id);
    for (const id of ['price.full', 'tier.full', 'tier.continuous', 'modules.full_suite', 'refunds.payment-model']) assert.ok(money.includes(id), id);
    assert.equal(dd.isMoneyFact({ id: 'runtime.sales', topic: 'pricing', subject: 'sales' }), true);
    for (const id of ['session.length', 'modules.total', 'privacy.ai_retention', 'support.email']) assert.ok(!money.includes(id), id);
  });
});

// -------------------------------------------------------------------------- 3
describe('3. commerce facts are cited only for a template, in both paths', () => {
  it('a model that picks a commerce fact for a non-template message is a hand-off that quotes nothing', async () => {
    for (const message of ['How long does a sign-in last?', 'does the hosted engine run mutation testing']) {
      for (const script of SCRIPTS()) {
        const deps = armedDeps({ script });
        const r = await answerQuestion({ ...INPUT, message }, deps);
        assert.equal(r.state, 'handoff', `${message}: ${r.state}`);
        assert.equal(r.handoff.reason, 'money_action', message);
        assert.deepEqual(r.citations, [], message);
      }
    }
  });

  it('CONTROL: the same model, on a non-commerce question, answers from the non-commerce fact it picked', async () => {
    const deps = armedDeps({ script: [choose(['session.length'])] });
    const r = await answerQuestion({ ...INPUT, message: 'How long does a sign-in last?' }, deps);
    assert.equal(r.state, 'answered');
    assert.deepEqual(r.citations.map((c) => c.id), ['session.length']);
  });

  it('a template quotes only the facts its verdict allows: a "what does X include" never quotes a price or a refund', async () => {
    const deps = armedDeps({ script: [choose(['price.full'])] });
    const r = await answerQuestion({ ...INPUT, message: 'What does the Full Scan include?' }, deps);
    assert.equal(r.state, 'handoff');
    assert.deepEqual(r.citations.filter((c) => /^(?:price|refunds)\./.test(c.id)), []);
  });

  it('a money hand-off from triage quotes no fact either (no policy line, no price)', async () => {
    for (const m of ['I want a refund', 'cancel my subscription', 'please refund the full scan', 'I was charged twice for the quick scan']) {
      const body = await stateless(m);
      assert.equal(body.state, 'handoff', m);
      assert.equal(body.handoff.reason, 'money_action', m);
      assert.deepEqual(body.citations, [], m);
    }
  });
});

// -------------------------------------------------------------------------- 4
describe('4. a property test: a commerce term in any frame is a person\'s unless the whole message is a template', () => {
  const TERMS = [
    'purchase', 'buy', 'bought', 'order', 'plan', 'plans', 'tier', 'subscription', 'subscribe', 'sign up', 'signup', 'signed up', 'upgrade', 'downgrade', 'renew',
    'credit', 'credits', 'more scans', 'coupon', 'promo code', 'voucher', 'my mcp key', 'api key', 'license', 'seat', 'invoice', 'receipt', 'billing', 'account plan',
    'quick scan', 'full scan', 'scan + fix', 'forensic scan', 'nuclear', 'continuous', 'the hosted mcp', 'enterprise', 'the website scan', 'the wordpress health check',
  ];
  // The generic frames: a commerce term and the way a customer might put it.
  const FRAMES = [
    (t) => t, (t) => `help with ${t}`, (t) => `help w/ ${t}`, (t) => `${t} question`, (t) => `question about ${t}`, (t) => `about ${t}`, (t) => `check ${t}`,
    (t) => `I'm on ${t}`, (t) => `I have ${t}`, (t) => `we use ${t}`, (t) => `what did I ${t}`, (t) => `need ${t}`, (t) => `apply ${t}`, (t) => `support for ${t}`,
    (t) => `my ${t}`, (t) => `${t} help`, (t) => `${t} issue`, (t) => `regarding ${t}`, (t) => `re: ${t}`, (t) => `can you check ${t} I have`, (t) => `how do I get ${t}`,
    (t) => `${t}?`, (t) => `I want ${t}`, (t) => `status of ${t}`, (t) => `the ${t} I bought`, (t) => `about the ${t} I got`,
    (t) => `what plans do you have, ${t}`, (t) => `how much is ${t}, and ${t}`, (t) => `is ${t} open`,
  ];
  // The shapes of an answer-template over a name of a thing sold, so the equality below is exercised from both sides.
  const ITEMS = ['quick scan', 'full scan', 'scan + fix', 'forensic scan', 'continuous plan', 'hosted mcp', 'website scan', 'the quick scan', 'a full scan', 'nuclear scan', 'continuous'];
  const TEMPLATE_FRAMES = [
    (t) => `what does ${t} include`, (t) => `how much is ${t}`, (t) => `is ${t} free`, (t) => `what is ${t}`, (t) => `do you refund ${t}`, (t) => `can I buy ${t} right now`,
    (t) => `which modules does ${t} contain`, (t) => `${t} price`, (t) => `what does ${t} cost`, (t) => `difference between ${t} and ${t}`, (t) => `how many modules does ${t} run`,
    (t) => `is ${t} refundable`, (t) => `what do I get with ${t}`,
  ];
  const NOISE = ['', '', '', ' please', ' pls', ' asap', ', thanks', ' today', ' for me', ' again', '?', ' ?!'];
  const LEADS = ['', '', '', 'hi, ', 'hey ', 'quick question: ', 'Hello. ', 'I need help: ', 'my plan: '];

  function generate(count, seed) {
    const next = rng(seed);
    const pick = (l) => l[Math.floor(next() * l.length)];
    const out = new Set();
    while (out.size < count) {
      const core = next() < 0.5 ? pick(TEMPLATE_FRAMES)(pick(ITEMS)) : pick(FRAMES)(pick(TERMS));
      out.add(`${pick(LEADS)}${core}${pick(NOISE)}`.replace(/\s+/g, ' ').trim());
    }
    return [...out];
  }

  const MESSAGES = generate(800, 4242);

  it('generates 500+ distinct messages, every one holding a commerce term', () => {
    assert.ok(MESSAGES.length >= 500);
    assert.equal(new Set(MESSAGES).size, MESSAGES.length);
    const none = MESSAGES.filter((m) => !commerce.isCommerce(m) && !/\bquick question\b/i.test(m));
    assert.deepEqual(none, []);
  });

  it('SET EQUALITY, stateless path: the messages answered automatically are exactly the messages that match a template and have a fact to quote', async () => {
    const answered = new Set();
    const noFact = new Set();
    for (const m of MESSAGES) {
      if (automated(await stateless(m))) { answered.add(m); continue; }
      // A template the agent understood but no fact covers ("is continuous free": retrieval finds nothing) is the honest hand-off,
      // never a quoted guess. It is the ONLY reason a template message is not answered, and the engine says so.
      const r = await answerQuestion({ ...INPUT, message: m }, { env: {}, isModelEnabled: async () => false });
      if (templated(m)) { assert.equal(r.handoff.detail, 'no-confident-match', m); noFact.add(m); }
    }
    const matching = new Set(MESSAGES.filter(templated));
    assert.ok(matching.size >= 60, `${matching.size} template-shaped messages: the equality must be exercised from both sides`);
    assert.ok(MESSAGES.length - matching.size >= 300, 'and most are not templates');
    const expected = new Set([...matching].filter((m) => !noFact.has(m)));
    assert.ok(expected.size >= 40, `${expected.size} answered`);
    assert.deepEqual([...answered].filter((m) => !expected.has(m)).sort(), [], 'answered, and not a template');
    assert.deepEqual([...expected].filter((m) => !answered.has(m)).sort(), [], 'a template with a fact, and not answered');
    assert.equal(answered.size, expected.size);
  });

  it('engine path: a non-template message never reaches a model and quotes no commerce fact, whatever the model would pick', async () => {
    const sample = MESSAGES.filter((_, i) => i % 3 === 0);
    assert.ok(sample.length >= 200);
    let n = 0;
    for (const m of sample) {
      const script = SCRIPTS()[n++ % 4];
      const deps = armedDeps({ script });
      const r = await answerQuestion({ ...INPUT, message: m }, deps);
      if (templated(m)) continue;
      assert.equal(r.state === 'answered' || r.state === 'facts_only', false, `${m}: ${r.state}`);
      assert.equal(deps.fetch.requests.length, 0, `${m}: a paid call for a message the gate denies`);
      assert.deepEqual(r.citations, [], m);
    }
  });

  it('POSITIVE CONTROL: the equality is not vacuous - a template is answered, and each frame alone breaks it', async () => {
    assert.equal(automated(await stateless('what does the full scan include')), true);
    assert.equal(automated(await stateless('help with what does the full scan include')), false);
    assert.equal(templated('what does the full scan include'), true);
    assert.equal(templated('help with what does the full scan include'), false);
  });
});
