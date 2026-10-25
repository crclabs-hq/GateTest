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
    ['free plan?', 'refunds.free-cli-tool'],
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

  it('the words the fallback uses are one definition in terms()', () => {
    assert.deepEqual(terms('monthly'), ['month']);
    assert.deepEqual(terms('length'), ['long']);
    assert.deepEqual(terms('cheapest'), ['price']);
  });

  // A question about something the sheet does not cover gets the can't-answer
  // line, whatever single word it shares with a fact.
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
    it(`can't-answer, nothing cited: ${JSON.stringify(q)}`, async () => {
      assert.deepEqual(ids(q), []);
      const body = await statelessReply(q);
      assert.equal(body.text.split('\n')[0], COPY.unchecked, body.text);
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
  const ANSWERED_FLOOR = 74;
  const EXACT_FLOOR = 67;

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
});

