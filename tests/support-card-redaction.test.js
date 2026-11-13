// =============================================================================
// SUPPORT — a payment card number is never stored, mailed or shown (PCI)
// =============================================================================
// Before: "my card is 4242 4242 4242 4242" was stored as typed in
// support_messages and quoted as typed in the ticket mail, the Ops ticket
// summary and the admin escalation list. The one redactor
// (lib/feedback-redact.js, which the support store already used for e-mail
// addresses) now also removes a Luhn-valid 13-19 digit number and the CVV /
// expiry written next to it, and the store, the ticket and both reads call it.
//
// Control pairs: every blocked shape beside the look-alikes that must stay
// (a Luhn-invalid number, a timestamp, a phone number, an order id, "node 18").
// Test card numbers are the documented processor ones, built at runtime.
// Known limit: redaction is per message, so a card split across two messages is not caught.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { redactCardData, redactFeedbackText, luhnValid } = require('../website/app/lib/feedback-redact');
const { handleChat, AGENT_ENABLED_ENV } = require('../website/app/lib/support/chat-handler');
const { buildTicket } = require('../website/app/lib/support/ticket');
const { buildSupport } = require('../website/app/lib/ops-app/support');
const store = require('../website/app/lib/support/store');
const adminReport = require('../website/app/lib/support/admin-report');
const { supportSql } = require('./helpers/support-sql');
const { scriptedFetch } = require('./helpers/support-deps');
const { RateLimiter, PRESETS } = require('../lib/rate-limit');

const NOW = new Date('2026-10-27T09:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret
const CARD = '[redacted-card]';

// The documented test numbers, assembled so no literal sits in the source.
const RAW = ['4242424242424242', '4000056655665556', '5555555555554444', '378282246310005'];
const GROUPS = {
  '4242424242424242': [4, 4, 4, 4], '4000056655665556': [4, 4, 4, 4], '5555555555554444': [4, 4, 4, 4], '378282246310005': [4, 6, 5],
};
const spaced = (n, sep) => { const g = GROUPS[n]; let i = 0; return g.map((len) => { const s = n.slice(i, i + len); i += len; return s; }).join(sep); };
const FORMS = RAW.flatMap((n) => [['spaces', n, spaced(n, ' ')], ['dashes', n, spaced(n, '-')], ['plain', n, n]]);

/** Independent of the redactor under test: every Luhn-valid 13-19 digit window in a string's digit groups. */
function luhnRunsIn(text) {
  const found = [];
  for (const m of String(text).matchAll(/\d+(?:[^\p{L}\p{N}]{1,4}\d+)*/gu)) {
    const groups = [...m[0].matchAll(/\d+/g)].map((g) => g[0]);
    for (let a = 0; a < groups.length; a++) {
      let d = '';
      for (let b = a; b < groups.length && d.length + groups[b].length <= 19; b++) {
        d += groups[b];
        if (d.length >= 13 && luhnValid(d)) found.push(d);
      }
    }
  }
  return found;
}

function mail() {
  const sent = [];
  const deliver = async (m) => { sent.push(m); return { ok: true, id: `m${sent.length}` }; };
  deliver.sent = sent;
  return deliver;
}
const env = () => ({ SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [AGENT_ENABLED_ENV]: '1' });
const limiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });
let ipCounter = 0;
function turn(sql, body, deliver = mail()) {
  ipCounter += 1;
  const ip = `203.0.113.${ipCounter % 250}`;
  const now = new Date(NOW.getTime() + ipCounter * 61_000);
  return handleChat({ body, session: null, clientIp: () => ip, env: env(), getSql: () => sql, deliver, statelessLimiter: limiter(), fetch: scriptedFetch([]), now });
}
const userTurns = (sql) => sql.state.messages.filter((m) => m.role === 'user').map((m) => m.content);

describe('the card redactor: what goes', () => {
  for (const [shape, n, typed] of FORMS) {
    it(`${n.slice(0, 4)}…${n.slice(-4)} typed with ${shape}`, () => {
      assert.equal(redactCardData(typed), CARD);
      assert.equal(redactCardData(`my card is ${typed} please help`), `my card is ${CARD} please help`);
      assert.ok(!redactFeedbackText(`pay with ${typed}.`).includes(n.slice(0, 6)));
    });
  }

  it('a card with its expiry and CVV is one redaction, whichever way round', () => {
    const n = spaced(RAW[0], ' ');
    for (const typed of [
      `${n} exp 12/28 cvv 123`, `${n}, expiry 12/2028, cvc 123`, `${n} 12/28`, `cvv 123 exp 12/28 ${n}`,
      `card: ${n} (exp: 12 / 28, CVV: 1234)`, `${n} expires 12-28 security code 123`,
    ]) {
      const out = redactCardData(typed);
      assert.ok(out.includes(CARD), typed);
      assert.ok(!/12\s*[/-]\s*(28|2028)|\b1234?\b/.test(out.replace(/\[redacted-card\]/g, '')), `${typed} -> ${out}`);
    }
    assert.equal(redactCardData(`card ${n} exp 12/28 cvv 123 thanks`), `card ${CARD} thanks`);
  });

  it('two cards in one message are both redacted, and a stray number in front does not shield one', () => {
    assert.equal(redactCardData(`${spaced(RAW[0], ' ')} ${spaced(RAW[2], ' ')}`), `${CARD} ${CARD}`);
    assert.ok(!luhnRunsIn(redactCardData(`order 12345 ${spaced(RAW[0], ' ')} x`)).length);
    assert.ok(!luhnRunsIn(redactCardData(`${RAW[1]} and ${RAW[3]}`)).length);
  });

  it('a labelled CVV is authentication data even with no number beside it', () => {
    assert.equal(redactCardData('my cvv is 123'), `my ${CARD}`);
  });

  it('redactFeedbackText (the feedback loop and the support turn) uses the same path', () => {
    assert.equal(redactFeedbackText(`card ${spaced(RAW[0], ' ')} exp 12/28`), `card ${CARD}`);
  });
});

describe('the card redactor: separators, scripts and cue grammar (review findings on 3f7ff3a4)', () => {
  const PANS = { visa: ['4111', '1111', '1111', '1111'], mc: ['5555', '5555', '5555', '4444'], amex: ['3782', '822463', '10005'] };
  const SEPARATORS = {
    dot: '.', 'double space': '  ', tab: '\t', newline: '\n', 'crlf': '\r\n', comma: ',', 'comma space': ', ', underscore: '_', slash: '/', pipe: '|',
    'non-breaking hyphen': '‑', 'en dash': '–', 'em dash': '—', 'minus sign': '−', 'figure dash': '‒', 'no-break space': ' ',
  };
  for (const [sepName, sep] of Object.entries(SEPARATORS)) {
    for (const [brand, groups] of Object.entries(PANS)) {
      it(`${brand} joined by ${sepName} is redacted, the text around it kept`, () => {
        const typed = groups.join(sep);
        assert.equal(redactCardData(typed), CARD);
        assert.equal(redactCardData(`pay with ${typed} today`), `pay with ${CARD} today`);
        assert.deepEqual(luhnRunsIn(redactFeedbackText(`x ${typed} y`)), []);
      });
    }
  }

  it('mixed separators inside one card are redacted', () => {
    assert.equal(redactCardData('4111 1111-1111.1111'), CARD);
    assert.equal(redactCardData('4111 \n 1111 \n 1111 \n 1111'), CARD);
  });

  const hidden = {
    'zero-width space inside a group': '41​11 1111 1111 1111',
    'zero-width joiner between groups': '4111‍ 1111 1111 1111',
    'word joiner and BOM': '4111⁠ 1111﻿ 1111 1111',
    'fullwidth digits': '４１１１ １１１１ １１１１ １１１１',
    'fullwidth digits, no separators': '４１１１１１１１１１１１１１１１',
    'Arabic-Indic digits': '٤١١١ ١١١١ ١١١١ ١١١١',
    'Devanagari digits': '४१११ ११११ ११११ ११११',
    'mixed ASCII and fullwidth': '4111 １１１１ 1111 １１１１',
  };
  for (const [name, typed] of Object.entries(hidden)) {
    it(`${name} is redacted`, () => {
      assert.equal(redactCardData(typed), CARD);
      assert.equal(redactCardData(`card ${typed} ok`), `card ${CARD} ok`);
    });
  }

  it('normalisation: with a card the result is NFKC text; with no card the input comes back byte for byte', () => {
    assert.equal(redactCardData('café ４１１１ １１１１ １１１１ １１１１ ﬁn'), `café ${CARD} fin`);
    const plain = 'order ４４１１ and é​– text';
    assert.equal(redactCardData(plain), plain);
  });

  const cues = {
    'cvv-123': ['my cvv-123 ok', `my ${CARD} ok`],
    'CVV number 123': ['the CVV number 123 ok', `the ${CARD} ok`],
    'cvv number is 123': ['cvv number is 123.', `${CARD}.`],
    'card verification value 123': ['card verification value 123 thanks', `${CARD} thanks`],
    'card verification code: 4567': ['card verification code: 4567 thanks', `${CARD} thanks`],
    'CVC2=987': ['CVC2=987', CARD],
    'security code 123': ['security code 123', CARD],
    'exp 12/27': ['it is exp 12/27 ok', `it is ${CARD} ok`],
    'expiry 12/2027': ['expiry 12/2027 ok', `${CARD} ok`],
    'expiration date: 03-28': ['expiration date: 03-28 ok', `${CARD} ok`],
    'Expiry: 3/29': ['Expiry: 3/29', CARD],
  };
  for (const [name, [typed, want]] of Object.entries(cues)) {
    it(`standalone cue "${name}" is redacted`, () => assert.equal(redactCardData(typed), want));
  }

  it('the new cue forms beside a card go with it', () => {
    const n = '4111 1111 1111 1111';
    assert.equal(redactCardData(`${n} cvv-123 exp 12/27`), CARD);
    assert.equal(redactCardData(`${n} card verification value 123, expiry 12/2027`), CARD);
    assert.equal(redactCardData(`${n} CVV number is 123 expiration date: 03-28 thanks`), `${CARD} thanks`);
  });

  const quiet = {
    'Luhn-invalid 16-digit order id': 'order 4111111111111112 shipped',
    'Luhn-invalid 16-digit order id, spaced': 'order 4111 1111 1111 1112 shipped',
    '20-digit run': 'ref 12345678901234567890',
    '20-digit run, spaced': 'ref 1234 5678 9012 3456 7890',
    'phone +1 415 555 0100': 'call +1 415 555 0100 now',
    'phone (415) 555-0100': 'call (415) 555-0100 now',
    'version 1.2.3.4': 'upgrade to 1.2.3.4 please',
    'IP 10.0.1.1': 'the box is at 10.0.1.1',
    'date 2026-10-28': 'it broke on 2026-10-28',
    'date and clock time': 'at 2026-10-28 09:00:00 it broke',
    'ordinary numbers': 'I ran 3 scans on 12 repos',
    'plan renewal date, no card': 'my plan expires 12/28',
    'non-ASCII text, no card': 'café – résumé ٤١',
    'a 12-digit number': '4111 1111 1111',
    'short exp-like word': 'we expect 12 of 28',
  };
  for (const [name, text] of Object.entries(quiet)) {
    it(`stays: ${name}`, () => {
      assert.equal(redactCardData(text), text);
      assert.equal(redactFeedbackText(text), text.replace(/\s+/g, ' ').trim());
    });
  }

  it('positive control for the quiet list: a Luhn-valid twin of the order id IS redacted', () => {
    assert.equal(redactCardData('order 4111111111111111 shipped'), `order ${CARD} shipped`);
    assert.equal(redactCardData('ref 4111 1111 1111 1111'), `ref ${CARD}`);
  });
});

describe('the card redactor: what stays (the transcript stays useful)', () => {
  const stays = [
    ['a Luhn-invalid 16-digit number', '4242 4242 4242 4243'],
    ['a Luhn-invalid 16-digit number, no separators', '4242424242424241'],
    ['a 13-digit timestamp', '1730000000000'],
    ['a phone number', 'call me on +64 21 123 4567'],
    ['a long phone number with dashes', 'ring 0800-123-456'],
    ['an order id', 'order 4411 is missing'],
    ['a version', 'we run node 18'],
    ['a date', 'it broke on 2026-10-25 at 09:00'],
    ['an expiry with no card beside it', 'my plan expires 12/28'],
    ['a 20-digit id', 'ref 12345678901234567890'],
  ];
  for (const [name, text] of stays) {
    it(name, () => {
      assert.equal(redactCardData(text), text);
      assert.equal(redactFeedbackText(text), text);
    });
  }

  it('the detector the sweep uses finds a card in every form (positive control for the sweep)', () => {
    for (const [, n, typed] of FORMS) assert.deepEqual(luhnRunsIn(typed), [n]);
    assert.deepEqual(luhnRunsIn('order 4411, node 18, 1730000000000'), []);
  });

  it('non-string input is not a crash', () => {
    assert.equal(redactCardData(null), '');
    assert.equal(redactCardData(undefined), '');
  });
});

describe('stored turns (support_messages)', () => {
  it('a card typed into chat is stored redacted, in the user turn, for every shape', async () => {
    const sql = supportSql();
    for (const [shape, n, typed] of FORMS) {
      const r = await turn(sql, { message: `my card is ${typed}, can you check it` });
      assert.equal(r.status, 200, shape);
    }
    const stored = userTurns(sql);
    assert.equal(stored.length, FORMS.length);
    for (const t of stored) { assert.ok(t.includes(CARD), t); assert.deepEqual(luhnRunsIn(t), [], t); }
    for (const [, n] of FORMS) assert.ok(!JSON.stringify(sql.state.messages).includes(n), 'the plain number appears nowhere');
  });

  it('card plus expiry plus CVV is stored as one redaction', async () => {
    const sql = supportSql();
    await turn(sql, { message: `charge ${spaced(RAW[1], ' ')} exp 12/28 cvv 123 please` });
    assert.deepEqual(userTurns(sql), [`charge ${CARD} please`]);
  });

  it('look-alikes are stored as typed', async () => {
    const sql = supportSql();
    const messages = ['order 4411 is missing', 'we run node 18 on the box', 'it failed at 1730000000000', `ref ${'4242 4242 4242 4243'}`];
    for (const message of messages) await turn(sql, { message });
    assert.deepEqual(userTurns(sql), messages);
  });

  it('the store itself refuses a card, whoever calls it (assistant turns too)', async () => {
    const sql = supportSql();
    await store.ensureSupportSchema(sql);
    const id = await store.createConversation(sql, { channel: 'web', ownerKey: null, contactEmail: null, ipKey: 'ip:x', now: NOW });
    await store.appendMessage(sql, { conversationId: id, role: 'user', content: `card ${RAW[0]}`, now: NOW });
    await store.appendMessage(sql, { conversationId: id, role: 'assistant', content: `you typed ${spaced(RAW[2], '-')}`, now: NOW });
    assert.deepEqual(sql.state.messages.map((m) => m.content), [`card ${CARD}`, `you typed ${CARD}`]);
  });

  it('a row stored before this fix is redacted on the way out of historyOf', async () => {
    const sql = supportSql();
    await store.ensureSupportSchema(sql);
    const id = await store.createConversation(sql, { channel: 'web', ownerKey: null, contactEmail: null, ipKey: 'ip:x', now: NOW });
    sql.state.messages.push({ id: 99, conversation_id: id, created_at: NOW, role: 'user', content: `old ${RAW[0]}`, state: null, model_state: null, citations: null });
    assert.deepEqual(await store.historyOf(sql, id), [{ role: 'user', content: `old ${CARD}` }]);
  });
});

describe('the model is never sent a card', () => {
  it('the message the engine and the model see carries [redacted-card]', async () => {
    const sql = supportSql();
    const seen = [];
    const fetchSpy = async (url, init) => { seen.push(String(init && init.body)); throw new Error('no network in tests'); };
    ipCounter += 1;
    const e = { ...env(), ANTHROPIC_API_KEY: 'k', GATETEST_SUPPORT_DAILY_AI_BUDGET_USD: '10' }; // gluecron:allow-secret
    await handleChat({
      body: { message: `how do I fix my scan, my card is ${spaced(RAW[0], ' ')}` }, session: null, clientIp: () => '198.51.100.9', env: e,
      getSql: () => sql, deliver: mail(), statelessLimiter: limiter(), fetch: fetchSpy, now: NOW,
    });
    for (const body of seen) assert.deepEqual(luhnRunsIn(body), [], 'a request to the model carried a card');
  });
});

describe('the ticket mail (support@)', () => {
  it('a hand-off with a card in the conversation mails it redacted: subject, body, every turn', async () => {
    const sql = supportSql();
    const deliver = mail();
    const r = await turn(sql, { message: `Can I talk to a person? My card ${spaced(RAW[3], ' ')} exp 01/29 cvv 1234 was declined`, contactEmail: 'c@example.com' }, deliver);
    assert.equal(r.body.handoff.ticket, 'filed');
    assert.equal(deliver.sent.length, 1);
    const m = deliver.sent[0];
    assert.ok(m.text.includes(CARD), m.text);
    assert.deepEqual(luhnRunsIn(`${m.subject}\n${m.text}`), []);
    assert.ok(!/01\/29|1234/.test(m.text), 'expiry and CVV are gone from the mail');
  });

  it('buildTicket redacts on its own, for a transcript that was never redacted (user and agent turns)', () => {
    const t = buildTicket({
      conversationId: 'sc_x', channel: 'web', reason: 'requested', contactEmail: 'c@example.com', signedIn: false,
      transcript: [{ role: 'user', content: `pay ${RAW[0]} exp 12/28\nline two ${spaced(RAW[1], '-')}` }, { role: 'assistant', content: `I see ${spaced(RAW[2], ' ')}` }],
    });
    assert.deepEqual(luhnRunsIn(t.text), []);
    assert.ok(t.text.includes(`> pay ${CARD}`));
    assert.ok(t.text.includes(`> line two ${CARD}`), 'the quoting keeps its line structure');
  });

  it('buildTicket leaves ids and numbers that fail Luhn as they were', () => {
    const t = buildTicket({
      conversationId: 'sc_x', channel: 'web', reason: 'requested', signedIn: false,
      transcript: [{ role: 'user', content: 'order 4411, node 18, 1730000000000, 4242 4242 4242 4243' }],
    });
    assert.ok(t.text.includes('> order 4411, node 18, 1730000000000, 4242 4242 4242 4243'));
  });
});

describe('what the Ops app and the admin report show', () => {
  const ON = { GATETEST_SUPPORT_AGENT_ENABLED: '1' };

  it('the Ops ticket summary is redacted even when the stored first message is not (a pre-fix row)', async () => {
    const row = { id: 'sc_aaaaaaaaaaaaaaaaaaaaaa', ticket_status: 'filed', at: NOW, contact_email: 'j@example.com', first_message: `refund me, card ${spaced(RAW[0], ' ')} exp 12/28` };
    const sql = async (strings) => {
      const text = strings.join('?').replace(/\s+/g, ' ').trim();
      if (/^SELECT c\.id, c\.ticket_status/.test(text)) return [row];
      if (/^SELECT ticket_status, COUNT/.test(text) || /^SELECT rating, COUNT/.test(text)) return [];
      throw new Error(`unhandled ${text.slice(0, 60)}`);
    };
    const out = await buildSupport({ sql, env: ON, now: NOW });
    assert.equal(out.tickets[0].summary, `refund me, card ${CARD}`);
  });

  it('the Ops ticket summary keeps look-alikes', async () => {
    const row = { id: 'sc_bbbbbbbbbbbbbbbbbbbbbb', ticket_status: 'filed', at: NOW, contact_email: null, first_message: 'order 4411 on node 18 at 1730000000000' };
    const sql = async (strings) => {
      const text = strings.join('?').replace(/\s+/g, ' ').trim();
      if (/^SELECT c\.id, c\.ticket_status/.test(text)) return [row];
      return [];
    };
    const out = await buildSupport({ sql, env: ON, now: NOW });
    assert.equal(out.tickets[0].summary, row.first_message);
  });

  it('the Ops summary reads the stored (already redacted) turn for a conversation filed through the handler', async () => {
    const sql = supportSql();
    await turn(sql, { message: `Can I talk to a person? card ${spaced(RAW[0], '-')}`, contactEmail: 'c@example.com' });
    const [conv] = [...sql.state.conversations.values()];
    const first = sql.state.messages.find((m) => m.conversation_id === conv.id && m.role === 'user').content;
    assert.deepEqual(luhnRunsIn(first), []);
  });

  it('the admin escalation list is redacted on read', async () => {
    const sql = supportSql();
    await turn(sql, { message: 'Can I talk to a person?', contactEmail: 'c@example.com' });
    const [conv] = [...sql.state.conversations.values()];
    sql.state.messages.find((m) => m.conversation_id === conv.id && m.role === 'user').content = `old row ${RAW[0]}`;
    const rep = await adminReport.supportReport({ sql, env: env(), now: NOW });
    const recent = rep.escalations.recent;
    assert.ok(recent.length > 0, 'the escalation is listed');
    for (const e of recent) assert.deepEqual(luhnRunsIn(e.firstMessage || ''), []);
    assert.ok(recent.some((e) => e.firstMessage === `old row ${CARD}`));
  });
});

describe('sweep: nothing the support tests type is stored with a Luhn-valid 13-19 digit run', () => {
  /** Every string in every support corpus, recursively. */
  function strings(v, out = []) {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
    return out;
  }
  const dir = __dirname;
  const corpora = fs.readdirSync(dir).filter((f) => /^support-.*\.json$/.test(f));
  const corpus = [...new Set(corpora.flatMap((f) => strings(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))))]
    .filter((s) => s.length > 0 && s.length <= 400);

  it('finds the corpora (the sweep is not vacuous)', () => {
    assert.ok(corpora.length >= 3, corpora.join(','));
    assert.ok(corpus.length >= 100, `${corpus.length} messages`);
  });

  it('every corpus message, bare and with a card typed into it, stored through the handler', async () => {
    const sql = supportSql();
    const typed = [];
    corpus.forEach((q, i) => {
      typed.push(q);
      const [, , shaped] = FORMS[i % FORMS.length];
      typed.push(`${q} my card is ${shaped} exp 12/28 cvv 123`);
    });
    // Bounded: the shared per-IP limiter is rotated per turn, so every one is accepted.
    for (const message of typed) {
      const r = await turn(sql, { message, contactEmail: 'sweep@example.com' });
      assert.ok(r.status === 200 || r.status === 429, `${r.status} for ${message.slice(0, 40)}`);
    }
    assert.ok(sql.state.messages.length >= typed.length, 'turns were stored');
    for (const m of sql.state.messages) {
      assert.deepEqual(luhnRunsIn(m.content), [], `${m.role}: ${m.content.slice(0, 80)}`);
    }
    const withCard = sql.state.messages.filter((m) => m.role === 'user' && m.content.includes(CARD));
    assert.ok(withCard.length >= corpus.length, 'the card-bearing variants were redacted, not dropped');
  });
});

describe('invisible characters inside a card never hide it (review of a3363385)', () => {
  // Copy-paste from banking apps and PDFs carries direction marks and soft
  // hyphens; the model path redacts the raw message, so these must go first.
  const HIDDEN = {
    'soft hyphen U+00AD': '­', 'LRM U+200E': '‎', 'RLM U+200F': '‏',
    'invisible times U+2062': '⁢', 'Mongolian vowel separator U+180E': '᠎',
    'variation selector U+FE0F': '️', 'combining acute U+0301': '́',
    'NUL': '\u0000', 'BEL': '\u0007', 'DEL': '\u007F',
  };
  for (const n of RAW) {
    for (const [name, ch] of Object.entries(HIDDEN)) {
      it(`${name} between the groups of ${n.slice(0, 4)}… is redacted`, () => {
        const out = redactCardData(`card ${spaced(n, ch)} thanks`);
        assert.equal(out, `card ${CARD} thanks`);
      });
    }
  }
  it('control: tab, newline and accented prose with no card come back byte for byte', () => {
    for (const s of ['line1\nI ran 3 scans\ton 12 repos\r\n', 'café naïve résumé', 'é decomposed accent, order 1234']) {
      assert.equal(redactCardData(s), s);
    }
  });
});
