'use strict';

/**
 * Test doubles for the support agent (tests/support-*.test.js): a scripted
 * model endpoint that records every request, in-memory call counters, and a
 * fully-armed deps object over the in-memory usage ledger the medic tests
 * use (tests/helpers/medic-deps.js withUsageLedger — one ledger fake).
 *
 * Nothing here ships: production counters and the control row are the
 * support store's (step 2), which is DB-backed.
 */

const { withUsageLedger } = require('./medic-deps');

function modelBody(text, { model = null, stop = 'end_turn', usage = null } = {}) {
  return {
    kind: 'response',
    status: 200,
    body: {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model,
      stop_reason: stop,
      content: [
        { type: 'thinking', thinking: '' },
        { type: 'text', text },
      ],
      usage: usage || { input_tokens: 1200, output_tokens: 150, cache_creation_input_tokens: 0, cache_read_input_tokens: 6000 },
    },
  };
}

/**
 * A model reply carrying a fact CHOICE — the only thing the support model
 * returns (lib/support/model.js CHOICE_SCHEMA): an intent, fact ids and a
 * confidence. It writes no text the customer sees.
 */
function choose(factIds = [], { intent = 'answer', confidence = 'high', ...rest } = {}) {
  return modelBody(JSON.stringify({ intent, fact_ids: factIds, confidence }), rest);
}

/**
 * A model reply whose text is whatever an attacker could make a model
 * write: prose, the retired { answer } schema, extra fields. Never shown.
 */
function rawReply(text, opts = {}) {
  return modelBody(typeof text === 'string' ? text : JSON.stringify(text), opts);
}

const httpError = (status = 529) => ({ kind: 'response', status, body: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } });
const networkError = () => ({ kind: 'throw' });
const refusal = () => ({ kind: 'response', status: 200, body: { type: 'message', stop_reason: 'refusal', content: [], usage: { input_tokens: 900, output_tokens: 0 } } });
const truncated = () => ({ kind: 'response', status: 200, body: { type: 'message', stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"intent":"answer","fact_ids":["price.qu' }], usage: { input_tokens: 900, output_tokens: 2048 } } });
const unparsable = () => ({ kind: 'response', status: 200, body: { type: 'message', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sure! The price is $29.' }], usage: { input_tokens: 900, output_tokens: 20 } } });

/** fetch double: answers `script` in order and records each request. Running past the script fails the test. */
function scriptedFetch(script = []) {
  const queue = [...script];
  const requests = [];
  async function fakeFetch(url, init) {
    const body = JSON.parse(init.body);
    requests.push({ url, headers: init.headers, body });
    const next = queue.shift();
    if (!next) throw new Error(`scriptedFetch: unexpected model call #${requests.length} (${body.model})`);
    if (next.kind === 'throw') throw new TypeError('fetch failed');
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      json: async () => next.body,
    };
  }
  fakeFetch.requests = requests;
  fakeFetch.remaining = () => queue.length;
  return fakeFetch;
}

/**
 * In-memory counters with the support store's contract (lib/support/store.js
 * supportCounters): read, an atomic-in-spirit reserve that re-checks every
 * cap and holds the worst case, and settle that releases the hold.
 */
function memoryCounters({ conversationCalls = 0, ipCallsToday = 0, failRead = false, failReserve = false } = {}) {
  const state = { conversationCalls, ipCallsToday, conversationEscalations: 0, ipEscalationsToday: 0, reserved: [], heldMicros: 0, settled: 0 };
  return {
    state,
    async read() {
      if (failRead) throw new Error('counters down');
      return { conversationCalls: state.conversationCalls, ipCallsToday: state.ipCallsToday, conversationEscalations: state.conversationEscalations, ipEscalationsToday: state.ipEscalationsToday };
    },
    async reserve(k) {
      if (failReserve) throw new Error('counters down');
      if (state.conversationCalls >= k.caps.perConversation) return { ok: false, reason: 'conversation cap' };
      if (state.ipCallsToday >= k.caps.perIpPerDay) return { ok: false, reason: 'per-IP daily cap' };
      if (k.tier === 'escalate' && state.conversationEscalations >= k.caps.escalationsPerConversation) return { ok: false, reason: 'conversation escalation cap' };
      if (k.tier === 'escalate' && state.ipEscalationsToday >= k.caps.escalationsPerIpPerDay) return { ok: false, reason: 'per-IP daily escalation cap' };
      if (k.spentMicros + state.heldMicros + k.worstCaseMicros > k.capMicros) return { ok: false, reason: 'support daily cap' };
      state.conversationCalls += 1;
      state.ipCallsToday += 1;
      if (k.tier === 'escalate') { state.conversationEscalations += 1; state.ipEscalationsToday += 1; }
      state.heldMicros += k.worstCaseMicros;
      state.reserved.push(k.tier);
      return { ok: true, worstCaseMicros: k.worstCaseMicros };
    },
    async settle({ hold }) {
      state.heldMicros -= hold.worstCaseMicros;
      state.settled += 1;
    },
  };
}

const NOW = new Date('2026-10-25T09:00:00Z');

/**
 * Deps with every gate open: the cap set, a key, the control on, counters
 * at zero, the platform ceiling allowing, an empty ledger. Override any
 * field to close one gate.
 */
function armedDeps({ script = [], env = {}, ...overrides } = {}) {
  const sql = withUsageLedger(async () => []);
  return {
    env: { GATETEST_SUPPORT_DAILY_AI_BUDGET_USD: '10', GATETEST_SALES_PAUSED: '0', ...env },
    now: NOW,
    sql,
    apiKey: 'test-key-not-a-real-key', // gluecron:allow-secret
    fetch: scriptedFetch(script),
    isModelEnabled: async () => true,
    counters: memoryCounters(),
    spendGuard: { checkServerSpend: async () => ({ allowed: true, reason: 'not-configured', spentMicros: 0, ceilingMicros: null }) },
    ...overrides,
  };
}

const INPUT = Object.freeze({ conversationId: 'conv-test-1', ipKey: 'iphash-test-1', history: [], account: null });

module.exports = {
  choose, rawReply, httpError, networkError, refusal, truncated, unparsable,
  scriptedFetch, memoryCounters, armedDeps, NOW, INPUT,
};
