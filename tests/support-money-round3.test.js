// =============================================================================
// SUPPORT AGENT - round 3 of the review of PR 7291 (fix/support-money-escapes).
//
// Round 2 made the gate default-deny. Round 3 measured what was left:
//   1. BLOCKING - a message about the customer's OWN purchase or plan ("I have a
//      question about my purchase", "my plan", "about my plan") was answered with
//      the sales status line, and "I signed up" / "sign me up" with how long a
//      sign-in lasts: a runtime or tier fact is not an answer to a personal case.
//      Fix (structural, default-deny.js personalMatter): a first/second-person
//      possessive or a personal-situation frame beside a commerce noun, or any
//      "sign up", goes to a person whatever facts matched. runtime.sales stays a
//      legitimate sole fact for a pure product question ("can I buy a scan right
//      now", "is checkout open" - two labelled tuning questions that a blanket
//      "never the only fact" rule would have sent to a person).
//   2. One-word money messages ("paise", "cashback", "payback") got the address
//      and no ticket (the two-word minimum). A short message now files unless it
//      is a greeting or an acknowledgement.
//   3. not_understood tickets shared the one global cap with money requests; a
//      flood used 40 of the 100. Money requests now have a reserved share.
//   4. Over-routing: plain product words ("contain", "retain", "give", "keep",
//      "provider", "paused" ...) were unread. They join FRAME_WORDS, and none may
//      be a word any money rule reads.
//   5. A refusal ("transfer my purchase to another repo") carries the address.
//
// Each block below was red on the head under review (e1afc352).
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');

const { handleChat, handleStatelessMessage, filesTicket, AGENT_ENABLED_ENV } = require('../website/app/lib/support/chat-handler');
const { answerQuestion } = require('../website/app/lib/support/engine');
const { COPY } = require('../website/app/lib/support/copy');
const { retrieve, SHEET, terms, moneyQuestionTerms } = require('../website/app/lib/support/facts');
const budget = require('../website/app/lib/support/budget');
const dd = require('../website/app/lib/support/default-deny');
const { MONEY_TERMS, MONEY_STEMS, moneyStemOf, foreignMoney } = require('../website/app/lib/support/intent');
const { MONEY_LEXICONS, wideSignal, extraSignal } = require('../website/app/lib/support/money-signal');
const { SUPPORT_EMAIL } = require('../website/app/lib/site-url');
const { supportSql } = require('./helpers/support-sql');
const { armedDeps, choose, scriptedFetch, INPUT } = require('./helpers/support-deps');
const { RateLimiter, PRESETS } = require('../lib/rate-limit');

const NOW = new Date('2026-10-27T09:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret

async function stateless(message) {
  const r = await handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9',
    limiter: { check: async () => ({ allowed: true }) },
  });
  return r.body;
}

function mail() {
  const sent = [];
  const deliver = async (m) => { sent.push(m); return { ok: true, id: `m${sent.length}` }; };
  deliver.sent = sent;
  return deliver;
}
const onEnv = (extra = {}) => ({ SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [AGENT_ENABLED_ENV]: '1', ...extra });
const limiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });

/** One agent-mode turn from one client with a contact address; the reply body. */
async function agentTurn(sql, deliver, message, i, { ip = null, env = onEnv() } = {}) {
  const r = await handleChat({
    body: { message, contactEmail: `c${i}@example.com` }, session: null, clientIp: () => ip || `198.51.100.${i % 250}.${Math.floor(i / 250)}`,
    env, getSql: () => sql, deliver, statelessLimiter: limiter(), fetch: scriptedFetch([]), now: new Date(NOW.getTime() + i * 1000),
  });
  return r.body;
}

// -------------------------------------------------------------------- 1
const PERSONAL = [
  'I need help with my purchase', 'I have a question about my purchase', 'I have a question about my plan', 'about my plan',
  'my purchase', 'my plan', 'need help with my purchase', 'about my purchase', 'I signed up', 'sign me up',
];

describe('1. a message about the customer\'s own purchase, plan or sign-up is a person\'s', () => {
  for (const m of PERSONAL) {
    it(`${JSON.stringify(m)}: a hand-off with no fact quoted, on the stateless path and the engine path (no model call)`, async () => {
      const body = await stateless(m);
      assert.equal(body.state, 'handoff', JSON.stringify(body));
      assert.equal(body.handoff.reason, 'not_understood');
      assert.deepEqual(body.citations, [], 'no sales status line, no unrelated fact');
      assert.ok(body.text.includes(SUPPORT_EMAIL));

      for (const ids of [['tier.full'], ['runtime.sales'], ['session.length']]) {
        const deps = armedDeps({ script: [choose(ids), choose(ids)] });
        const r = await answerQuestion({ ...INPUT, message: m }, deps);
        assert.equal(r.state, 'handoff', `${r.state} ${JSON.stringify(r.citations)}`);
        assert.equal(r.handoff.reason, 'not_understood');
        assert.equal(deps.fetch.requests.length, 0, 'the gate stops it before any paid call');
        assert.deepEqual(r.citations, []);
      }
    });
  }

  it('the gate itself denies each of them, whatever the retrieval found (the verdict, with the facts it would be given)', () => {
    const tier = SHEET.facts.find((f) => f.id === 'tier.full');
    const session = SHEET.facts.find((f) => f.id === 'session.length');
    for (const m of PERSONAL) {
      for (const f of [tier, session]) {
        const v = dd.automationVerdict(m, [{ fact: f, score: 9 }]);
        assert.equal(v.allow, false, m);
        // Round 4: the commerce is template-only, so most of these are denied as commerce-not-template; the older reasons still stand behind it.
        assert.ok(['commerce-not-template', 'personal-matter', 'unread-words', 'complaint-shape'].includes(v.reason), `${m}: ${v.reason}`);
      }
    }
  });

  it('CONTROL: the same facts still answer a pure product question about a tier, a plan or the sales status', async () => {
    const tier = SHEET.facts.find((f) => f.id === 'tier.continuous');
    assert.equal(dd.automationVerdict('what does the continuous plan include', [{ fact: tier, score: 9 }]).allow, true);
    for (const m of [
      'what does the continuous plan include', 'What does the Full Scan include?', 'Can I buy a scan right now?', 'is checkout open',
      'what does Scan + Fix include', 'how long does a sign-in last', 'how do I turn off telemetry', 'what does the quick scan check',
    ]) {
      const body = await stateless(m);
      assert.notEqual(body.state, 'handoff', `${m} -> ${body.text.split('\n')[0]}`);
      assert.ok(body.citations.length > 0, m);
    }
  });

  it('CONTROL: a personal frame without a commerce noun is not a personal matter (the noun is what makes it a case)', () => {
    assert.equal(dd.automationVerdict('how do I turn off telemetry', retrieve('how do I turn off telemetry')).allow, true);
    // Round 4: "the quick scan" is a thing sold, so the same words about it are a person's unless the message is a template.
    assert.equal(dd.automationVerdict('I want to know what the hosted engine skips', retrieve('what the hosted engine skips')).allow, true);
    assert.equal(dd.automationVerdict('I want to know what the quick scan checks', retrieve('what the quick scan checks')).reason, 'commerce-not-template');
  });

  it('every shape of the frame goes to a person: possessive, situation, sign-up, in either order, either quote mark', async () => {
    for (const m of [
      'what is included in my plan', 'does my subscription cover every repo', 'our plan, what does it include', 'what does your plan include for me, my order is 5',
      'I bought the full scan, what does it contain', 'we signed up last week, what does the quick scan check', 'I’ve upgraded, what does the continuous plan include',
      'I need help with billing for the quick scan', 'how do I sign up', 'signed up, what does the full scan include', 'sign-up page',
      'which plan am I on', 'which of my orders did the full scan cover',
    ]) {
      const body = await stateless(m);
      assert.equal(body.state, 'handoff', m);
    }
  });
});

// -------------------------------------------------------------------- 2
describe('2. a one-word money message files a ticket; a greeting does not', () => {
  const MONEY_WORDS = ['paise', 'cashback', 'payback', 'paisa'];

  it('filesTicket: a single non-greeting word or a symbol files; a greeting, an acknowledgement or punctuation does not', () => {
    const nu = { reason: 'not_understood' };
    for (const m of MONEY_WORDS) assert.equal(filesTicket(nu, m), true, m);
    assert.equal(filesTicket(nu, 'asdf'), true, 'anything not known to be a greeting is a person\'s');
    for (const m of ['hi', 'Hi!', 'hello', 'thanks', 'THANKS.', 'ok', 'hey', '你好', '?', '...', '  ']) assert.equal(filesTicket(nu, m), false, JSON.stringify(m));
    // Round 4: the greeting check is script-aware and covers the common two-word greetings; anything else of two words files.
    assert.equal(filesTicket(nu, 'hi there'), false, 'a two-word greeting says nothing');
    assert.equal(filesTicket(nu, 'refund pls'), true);
    assert.equal(filesTicket(nu, 'do something'), true);
  });

  for (const m of MONEY_WORDS) {
    it(`${JSON.stringify(m)} through the chat: one ticket, filed, and the reply says a person will reply`, async () => {
      const sql = supportSql(); const deliver = mail();
      const body = await agentTurn(sql, deliver, m, 1);
      assert.equal(body.state, 'handoff');
      assert.equal(body.handoff.reason, 'not_understood');
      assert.equal(body.handoff.ticket, 'filed');
      assert.equal(deliver.sent.length, 1);
      assert.match(body.text, /A person from GateTest will reply by e-mail/);
    });
  }

  it('CONTROL: "hi" and "thanks" stay address-only: no ticket', async () => {
    for (const m of ['hi', 'thanks']) {
      const sql = supportSql(); const deliver = mail();
      const body = await agentTurn(sql, deliver, m, 1);
      assert.equal(body.state, 'handoff');
      assert.equal(body.handoff.ticket, 'none');
      assert.equal(deliver.sent.length, 0);
      assert.ok(body.text.includes(`e-mail ${SUPPORT_EMAIL}`));
    }
  });
});

// -------------------------------------------------------------------- 3
/** A letters-only suffix that makes a message unique without a digit (a digit is an unread symbol, which files as a money case). */
const letters = (n) => (n === 0 ? 'a' : (() => { let out = ''; for (let k = n; k > 0; k = Math.floor(k / 26)) out = String.fromCharCode(97 + (k % 26)) + out; return out; })());

describe('3. money tickets have a reserved share the not-understood flood cannot take', () => {
  it('the caps: a money request is tested against the whole shared cap, a sub-capped reason against it less the reserve', () => {
    const G = budget.DEFAULT_MAX_TICKETS_PER_DAY;
    const reserve = Math.ceil(G * budget.MONEY_TICKET_RESERVE_SHARE);
    assert.ok(reserve > 0 && reserve < G);
    for (const r of ['money_action', 'requested']) assert.equal(budget.supportTicketCaps({}, r).global, G, r);
    for (const r of ['not_understood', 'unsupported_language']) assert.equal(budget.supportTicketCaps({}, r).global, G - reserve, r);
    // Follows the configured cap; a nonsense or zero cap permits nothing.
    assert.equal(budget.supportTicketCaps({ [budget.MAX_TICKETS_PER_DAY_ENV]: '10' }, 'not_understood').global, 5);
    assert.equal(budget.supportTicketCaps({ [budget.MAX_TICKETS_PER_DAY_ENV]: '10' }, 'money_action').global, 10);
    assert.equal(budget.supportTicketCaps({ [budget.MAX_TICKETS_PER_DAY_ENV]: '0' }, 'not_understood').global, 0);
    assert.equal(budget.supportTicketCaps({ [budget.MAX_TICKETS_PER_DAY_ENV]: 'x' }, 'money_action').global, 0);
  });

  it('a flood of 100 not_understood messages (and 60 unreadable-script ones) still leaves every money ticket fileable', async () => {
    const sql = supportSql(); const deliver = mail();
    const LONG = 'здравствуйте, я хочу вернуть деньги за подписку';
    let i = 0;
    for (let n = 0; n < 100; n += 1) await agentTurn(sql, deliver, `Do you integrate with Bitbucket pipelines? zz${letters(n)}`, i++);
    const afterNotUnderstood = deliver.sent.length;
    assert.ok(afterNotUnderstood > 0 && afterNotUnderstood <= budget.TICKET_SUB_CAPS.not_understood.global, `${afterNotUnderstood} filed`);
    for (let n = 0; n < 60; n += 1) await agentTurn(sql, deliver, `${LONG} ${n}`, i++);
    const flooded = deliver.sent.length;
    const G = budget.DEFAULT_MAX_TICKETS_PER_DAY;
    const reserve = Math.ceil(G * budget.MONEY_TICKET_RESERVE_SHARE);
    assert.ok(flooded <= G - reserve, `the flood filed ${flooded}, more than the ${G - reserve} the reserve leaves it`);

    let money = 0;
    for (let n = 0; n < reserve; n += 1) {
      const body = await agentTurn(sql, deliver, 'I want a refund', i++);
      if (body.handoff && body.handoff.ticket === 'filed') money += 1;
    }
    assert.equal(money, reserve, `${money} of ${reserve} money tickets filed after the flood`);
    assert.equal(deliver.sent.length, flooded + reserve);
  });

  it('CONTROL (the old behaviour is what the test would catch): without the reserve the same flood leaves fewer money slots', () => {
    const G = budget.DEFAULT_MAX_TICKETS_PER_DAY;
    const old = G - (budget.TICKET_SUB_CAPS.not_understood.global + budget.TICKET_SUB_CAPS.unsupported_language.global);
    const now = Math.ceil(G * budget.MONEY_TICKET_RESERVE_SHARE);
    assert.ok(now > old, `reserve ${now} vs what the sub-caps alone left ${old}`);
  });

  it('the comment says what is true: a sub-cap bounds its own reason, the shared row counts every ticket, money has a reserve', () => {
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'website/app/lib/support/budget.js'), 'utf8');
    assert.match(src, /every ticket - a sub-capped reason's too - is counted\s+\* on the one shared `global` row/);
    assert.match(src, /RESERVED share of the shared cap/);
    assert.doesNotMatch(src, /must not use\s+\/\/ up the tickets money requests share/);
  });
});

// -------------------------------------------------------------------- 4
describe('4. plain product words are read, and no money word is among them', () => {
  const PLAIN = [
    'which modules does the quick scan contain', 'what does the forensic scan contain', 'what does the wordpress health check contain', 'does the website scan contain every finding',
    'does the hosted scan skip any modules', 'which modules does the full scan skip', 'how long does the AI provider retain my code', 'does the AI provider keep my code',
    'do you keep my code', 'how long do you keep my code', 'which AI provider keeps my code', 'what does Scan + Fix give me',
    'what does the MCP server give me', 'what does the Forensic scan give me', 'which modules does the hosted scanner never run', 'which scanner modules never run on your servers',
    'what does the quick scan run', 'which modules does the hosted engine never run', 'how do I keep telemetry off', 'does the hosted engine run mutation testing',
    'do you retain the content sent to the AI provider', 'how long is content retained by the AI provider', 'which modules does the full suite run', 'which modules does a hosted full scan run',
    'does the full scan contain 89 modules', 'how many modules does the hosted engine skip', 'which scan contains the most modules',
    'does the hosted scanner execute my tests', 'are sales paused',
  ];

  for (const m of PLAIN) {
    it(`answered: ${JSON.stringify(m)}`, async () => {
      const body = await stateless(m);
      assert.notEqual(body.state, 'handoff', body.text.split('\n')[0]);
      assert.ok(body.citations.length > 0);
      assert.deepEqual(body.citations.filter((c) => /^(?:refunds|price)\./.test(c.id)), [], 'no refund or price fact is quoted to a plain question');
    });
  }

  it('CONTROL: the new words beside a money word are still a person\'s (the frame never masks money)', async () => {
    for (const m of [
      'give me my money back', 'give me a refund', 'give me a discount', 'give me a credit', 'keep my money', 'retain my payment', 'skip the charge',
      'the provider charged me twice', 'the scanner took my cash', 'paused my payment', 'run my card again', 'keep my card on file',
      'give me the full scan for free', 'does the full scan contain a refund', 'which model of payment do you run',
    ]) {
      const body = await stateless(m);
      assert.equal(body.state, 'handoff', m);
      assert.ok(['money_action', 'not_understood'].includes(body.handoff.reason), `${m}: ${body.handoff.reason}`);
    }
  });

  const WORDS = dd.FRAME_WORDS.split(/\s+/).filter(Boolean);
  /** Which money lexicon reads this word, or null. One checker, so the positive control below uses the same one. */
  function readByMoney(w) {
    if (MONEY_TERMS.test(w)) return 'MONEY_TERMS';
    if (MONEY_STEMS.some((s) => w.startsWith(s)) || moneyStemOf(w)) return 'MONEY_STEMS';
    if (MONEY_LEXICONS.EXTRA.test(w)) return 'EXTRA';
    if (MONEY_LEXICONS.WRONGED.test(w)) return 'WRONGED';
    if (MONEY_LEXICONS.SQUASH_STEMS.some((s) => w.toLowerCase().includes(s))) return 'SQUASH_STEMS';
    if (MONEY_LEXICONS.SKELETONS.has(w.toLowerCase()) || MONEY_LEXICONS.FUZZY_STEMS.includes(w.toLowerCase())) return 'SKELETONS/FUZZY_STEMS';
    if (wideSignal(w) || extraSignal(w, w, false)) return 'wideSignal';
    if (foreignMoney(w)) return 'foreignMoney';
    if (moneyQuestionTerms(w).length > 0) return 'money category (pricing/refunds topic hints)';
    return null;
  }

  it('POSITIVE CONTROL: the checker reads real money words in every lexicon it checks', () => {
    for (const w of ['refund', 'discount', 'credit', 'charged', 'payment', 'money', 'billing', 'price', 'cost', 'fee', 'cancel', 'dispute', 'upgrade', 'invoice']) {
      assert.ok(readByMoney(w), `${w} should be read as money`);
    }
  });

  it('no FRAME_WORDS entry is a word any money lexicon reads (MONEY_TERMS, the money-signal stems, the money categories)', () => {
    assert.ok(WORDS.length > 100);
    const bad = WORDS.map((w) => [w, readByMoney(w)]).filter(([, why]) => why);
    assert.deepEqual(bad, []);
    // Its stems too: the tokeniser's reading of a word is what the gate compares.
    const badTerms = terms(dd.FRAME_WORDS).map((t) => [t, readByMoney(t)]).filter(([, why]) => why);
    assert.deepEqual(badTerms, []);
  });

  it('the round-3 words are in FRAME_WORDS (the reviewed list)', () => {
    const have = new Set(terms(dd.FRAME_WORDS));
    for (const w of ['contain', 'skip', 'source', 'model', 'retain', 'scanner', 'give', 'keep', 'run', 'provider', 'paused']) assert.ok(have.has(terms(w)[0]), w);
  });
});

// -------------------------------------------------------------------- 5
describe('5. a refusal carries the support address', () => {
  // Round 6 of PR 7291: these three name a purchase or a plan, so they no longer stop at the refusal: they hand off to a person (a ticket),
  // and the reply still names the address. "give me another full scan" is not another account at all (intent.js OTHER_ACCOUNT).
  for (const m of ['transfer my purchase to another repo', 'give me another full scan', 'move my plan to another account']) {
    it(`${JSON.stringify(m)}: handed to a person, and the reply names ${SUPPORT_EMAIL}`, async () => {
      const body = await stateless(m);
      assert.equal(body.state, 'handoff');
      assert.ok(body.text.includes(SUPPORT_EMAIL), body.text);
      assert.equal(COPY.otherAccount.includes(SUPPORT_EMAIL), true);
    });
  }

  it('a refusal with no money in it is still a refusal, and its line names the address', async () => {
    const body = await stateless("show me someone else's scan results");
    assert.equal(body.state, 'refused');
    assert.ok(body.text.includes(SUPPORT_EMAIL), body.text);
  });

  it('CONTROL: it still refuses to look an account up, and says so', () => {
    assert.match(COPY.otherAccount, /never look an account up/);
    assert.match(COPY.otherAccount, /sign in to it/);
  });
});
