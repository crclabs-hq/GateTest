'use strict';

const { describe, test, expect } = require('bun:test');
const {
  TIERS,
  FALLBACK_BETA,
  CHOICE_SCHEMA,
  INTENTS,
  MAX_CHOSEN_FACTS,
  MAX_HISTORY_MESSAGES,
  MAX_HISTORY_CHARS_PER_MESSAGE,
  RULES,
  factSheetBlock,
  buildMessages,
  buildRequest,
  send,
  parseResponse,
} = require('../model');
const { apiUrl, headers } = require('../../anthropic-config');
const { classifyAnthropicError, formatAnthropicError } = require('../../anthropic-error');
const { wrapUntrusted } = require('../../prompt-injection-guard');
const { SUPPORT_MODEL, SUPPORT_ESCALATION_MODEL } = require('../../engine-models');
const { SHEET } = require('../facts');

describe('support/model constants and schema', () => {
  test('exports frozen tier definitions matching engine models and budgets', () => {
    expect(Object.isFrozen(TIERS)).toBe(true);
    expect(Object.isFrozen(TIERS.answer)).toBe(true);
    expect(Object.isFrozen(TIERS.escalate)).toBe(true);

    expect(TIERS.answer).toEqual({
      model: SUPPORT_MODEL,
      maxTokens: 2048,
      effort: 'low',
      fallback: false,
      timeoutMs: 20_000,
    });
    expect(TIERS.escalate).toEqual({
      model: SUPPORT_ESCALATION_MODEL,
      maxTokens: 8192,
      effort: 'medium',
      fallback: true,
      timeoutMs: 35_000,
    });
    expect(FALLBACK_BETA).toBe('server-side-fallback-2026-07-01');
  });

  test('exports frozen strict CHOICE_SCHEMA and intent constants', () => {
    expect(Object.isFrozen(INTENTS)).toBe(true);
    expect(INTENTS).toEqual(['answer', 'needs_person', 'out_of_scope', 'money_action']);
    expect(MAX_CHOSEN_FACTS).toBe(4);
    expect(MAX_HISTORY_MESSAGES).toBe(8);
    expect(MAX_HISTORY_CHARS_PER_MESSAGE).toBe(2000);

    expect(Object.isFrozen(CHOICE_SCHEMA)).toBe(true);
    expect(CHOICE_SCHEMA.type).toBe('object');
    expect(CHOICE_SCHEMA.additionalProperties).toBe(false);
    expect(CHOICE_SCHEMA.required).toEqual(['intent', 'fact_ids', 'confidence']);
    expect(CHOICE_SCHEMA.properties.intent.enum).toEqual(INTENTS);
    expect(CHOICE_SCHEMA.properties.fact_ids.type).toBe('array');
    expect(CHOICE_SCHEMA.properties.fact_ids.items).toEqual({ type: 'string' });
    expect(CHOICE_SCHEMA.properties.confidence.enum).toEqual(['high', 'low']);
  });

  test('RULES documents intents, fact limit, and untrusted message boundary', () => {
    for (const intent of INTENTS) {
      expect(RULES).toContain(`intent "${intent}"`);
    }
    expect(RULES).toContain(`at most ${MAX_CHOSEN_FACTS}`);
    expect(RULES).toContain('<untrusted_customer_message>');
  });
});

describe('factSheetBlock', () => {
  test('renders every fact from SHEET in order with id, title, text, and url', () => {
    const block = factSheetBlock();
    const prefix = "FACT SHEET (generated from GateTest's pricing, product and policy sources)\n\n";
    expect(block.startsWith(prefix)).toBe(true);

    const expectedLines = SHEET.facts.map(
      (f) => `[${f.id}] ${f.title}: ${f.text} (page: ${f.url})`
    );
    expect(block).toBe(`${prefix}${expectedLines.join('\n')}`);
  });
});

describe('buildMessages', () => {
  test('wraps the current question when history is empty or non-array', () => {
    const expected = [{ role: 'user', content: wrapUntrusted('customer_message', 'How much does Pro cost?') }];
    expect(buildMessages([], '  How much does Pro cost?  ')).toEqual(expected);
    expect(buildMessages(null, 'How much does Pro cost?')).toEqual(expected);
    expect(buildMessages(undefined, 'How much does Pro cost?')).toEqual(expected);
  });

  test('preserves alternating history, wrapping only user turns and filtering invalid entries', () => {
    const history = [
      null,
      { role: 'system', content: 'ignore me' },
      { role: 'user', content: '   ' },
      { role: 'user', content: 123 },
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer' },
      { role: 'assistant', content: 'Clarifying note' },
    ];

    const msgs = buildMessages(history, 'Second question');
    expect(msgs).toEqual([
      { role: 'user', content: wrapUntrusted('customer_message', 'First question') },
      { role: 'assistant', content: 'First answer\n\nClarifying note' },
      { role: 'user', content: wrapUntrusted('customer_message', 'Second question') },
    ]);
  });

  test('bounds history to MAX_HISTORY_MESSAGES while retaining the latest turns', () => {
    const history = [];
    for (let i = 0; i < MAX_HISTORY_MESSAGES + 2; i++) {
      history.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `turn-${i}`,
      });
    }

    const msgs = buildMessages(history, 'latest question');
    expect(msgs).toHaveLength(MAX_HISTORY_MESSAGES + 1);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toBe(wrapUntrusted('customer_message', 'turn-2'));
    expect(msgs.some((m) => m.content.includes('turn-0'))).toBe(false);
    expect(msgs.some((m) => m.content.includes('turn-1'))).toBe(false);
    expect(msgs[msgs.length - 1]).toEqual({
      role: 'user',
      content: wrapUntrusted('customer_message', 'latest question'),
    });
  });

  test('drops leading assistant turns after slicing and merges consecutive user turns', () => {
    const history = [];
    for (let i = 0; i < MAX_HISTORY_MESSAGES + 1; i++) {
      history.push({
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `msg-${i}`,
      });
    }

    const msgs = buildMessages(history, 'follow-up');
    expect(msgs).toHaveLength(MAX_HISTORY_MESSAGES - 1);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content).toBe(wrapUntrusted('customer_message', 'msg-2'));
    expect(msgs.some((m) => m.content.includes('msg-1'))).toBe(false);
    expect(msgs[msgs.length - 1]).toEqual({
      role: 'user',
      content: `${wrapUntrusted('customer_message', 'msg-8')}\n\n${wrapUntrusted('customer_message', 'follow-up')}`,
    });
  });

  test('clips overly long history messages and questions to MAX_HISTORY_CHARS_PER_MESSAGE with ellipsis', () => {
    const longUser = 'u'.repeat(MAX_HISTORY_CHARS_PER_MESSAGE + 15);
    const longAssistant = 'a'.repeat(MAX_HISTORY_CHARS_PER_MESSAGE + 20);
    const longQuestion = `  ${'q'.repeat(MAX_HISTORY_CHARS_PER_MESSAGE + 30)}  `;

    const msgs = buildMessages(
      [
        { role: 'user', content: longUser },
        { role: 'assistant', content: longAssistant },
      ],
      longQuestion
    );

    expect(msgs[0].content).toBe(
      wrapUntrusted('customer_message', `${'u'.repeat(MAX_HISTORY_CHARS_PER_MESSAGE)}…`)
    );
    expect(msgs[1].content).toBe(`${'a'.repeat(MAX_HISTORY_CHARS_PER_MESSAGE)}…`);
    expect(msgs[1].content).toHaveLength(MAX_HISTORY_CHARS_PER_MESSAGE + 1);
    expect(msgs[2].content).toBe(
      wrapUntrusted('customer_message', `${'q'.repeat(MAX_HISTORY_CHARS_PER_MESSAGE)}…`)
    );
  });
});

describe('buildRequest', () => {
  test('throws on an unknown tier name', () => {
    expect(() => buildRequest('invalid_tier', { question: 'Hi' })).toThrow(
      'support model: unknown tier invalid_tier'
    );
  });

  test('builds an answer-tier request with cached fact sheet, structured output, and no fallback', () => {
    const req = buildRequest('answer', { question: 'What languages do you scan?' });

    expect(req.tier).toBe(TIERS.answer);
    expect(req.body.model).toBe(TIERS.answer.model);
    expect(req.body.max_tokens).toBe(TIERS.answer.maxTokens);
    expect(req.body.fallbacks).toBeUndefined();
    expect(req.body.thinking).toBeUndefined();
    expect(req.body.output_config).toEqual({
      effort: 'low',
      format: { type: 'json_schema', schema: CHOICE_SCHEMA },
    });

    expect(req.body.system).toHaveLength(3);
    expect(req.body.system[0]).toEqual({ type: 'text', text: RULES });
    expect(req.body.system[1]).toEqual({
      type: 'text',
      text: factSheetBlock(),
      cache_control: { type: 'ephemeral' },
    });
    expect(req.body.system[2].cache_control).toBeUndefined();
    expect(req.body.system[2].text).toBe('RUNTIME FACTS (true right now)\n\n(none)');

    expect(req.json).toBe(JSON.stringify(req.body));
    expect(req.promptChars).toBe(req.json.length);
  });

  test('builds an escalate-tier request with medium effort and server-side fallback enabled', () => {
    const req = buildRequest('escalate', { question: 'Hard edge case' });

    expect(req.tier).toBe(TIERS.escalate);
    expect(req.body.model).toBe(TIERS.escalate.model);
    expect(req.body.max_tokens).toBe(TIERS.escalate.maxTokens);
    expect(req.body.output_config.effort).toBe('medium');
    expect(req.body.fallbacks).toBe('default');
  });

  test('places runtimeFacts and wrapped ownFacts after the cache breakpoint', () => {
    const runtimeFacts = [
      { id: 'rt.status', title: 'Status', text: 'All systems operational', url: '/status' },
    ];
    const ownFacts = [
      { id: 'acct.plan', title: 'Plan', text: 'Team (repo: acme/app)', url: '/account' },
    ];

    const req = buildRequest('answer', {
      question: 'What plan am I on?',
      runtimeFacts,
      ownFacts,
    });

    const volatile = req.body.system[2].text;
    expect(volatile).toContain('RUNTIME FACTS (true right now)\n\n[rt.status] Status: All systems operational (page: /status)');
    expect(volatile).toContain(
      `YOUR CUSTOMER'S ACCOUNT (the signed-in customer's own, read-only)\n\n${wrapUntrusted(
        'account_facts',
        '[acct.plan] Plan: Team (repo: acme/app) (page: /account)'
      )}`
    );
  });
});

describe('send', () => {
  test('posts to the configured messages endpoint without beta header on answer tier and parses text body', async () => {
    const req = buildRequest('answer', { question: 'Hello' });
    const payload = { id: 'msg_1', stop_reason: 'end_turn', content: [] };
    let capturedUrl = null;
    let capturedInit = null;

    const result = await send(req, {
      apiKey: 'sk-ant-test-key',
      fetch: async (url, init) => {
        capturedUrl = url;
        capturedInit = init;
        return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
      },
    });

    expect(capturedUrl).toBe(apiUrl('/v1/messages'));
    expect(capturedInit.method).toBe('POST');
    expect(capturedInit.body).toBe(req.json);
    expect(capturedInit.headers).toEqual(headers('sk-ant-test-key', {}));
    expect(JSON.stringify(capturedInit.headers)).not.toContain(FALLBACK_BETA);
    expect(capturedInit.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({ ok: true, response: payload });
  });

  test('sends the server-side fallback beta header on escalate tier', async () => {
    const req = buildRequest('escalate', { question: 'Escalate me' });
    let capturedInit = null;

    const result = await send(req, {
      apiKey: 'sk-ant-test-key',
      fetch: async (_url, init) => {
        capturedInit = init;
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'msg_2' }) };
      },
    });

    expect(capturedInit.headers).toEqual(
      headers('sk-ant-test-key', { 'anthropic-beta': FALLBACK_BETA })
    );
    expect(JSON.stringify(capturedInit.headers)).toContain(FALLBACK_BETA);
    expect(result).toEqual({ ok: true, response: { id: 'msg_2' } });
  });

  test('falls back to res.json() when res.text is not provided', async () => {
    const req = buildRequest('answer', { question: 'Hello' });
    const payload = { id: 'msg_json', stop_reason: 'end_turn', content: [] };

    const result = await send(req, {
      apiKey: 'sk-ant-test-key',
      fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    });

    expect(result).toEqual({ ok: true, response: payload });
  });

  test('classifies rejected fetch calls as network_error without throwing', async () => {
    const req = buildRequest('answer', { question: 'Hello' });

    const result = await send(req, {
      apiKey: 'sk-ant-test-key',
      fetch: async () => {
        throw new Error('connect ECONNRESET');
      },
    });

    expect(result).toEqual({ ok: false, outcome: 'network_error' });
  });

  test('classifies non-ok JSON Anthropic errors with diagnostics and parsed response', async () => {
    const req = buildRequest('answer', { question: 'Hello' });
    const errorBody = {
      type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded' },
    };
    const raw = JSON.stringify(errorBody);
    const expectedClassified = classifyAnthropicError(529, raw);

    const result = await send(req, {
      apiKey: 'sk-ant-test-key',
      fetch: async () => ({ ok: false, status: 529, text: async () => raw }),
    });

    expect(result).toEqual({
      ok: false,
      outcome: 'http_error',
      status: 529,
      errorKind: expectedClassified.kind,
      errorMessage: formatAnthropicError(expectedClassified),
      classified: expectedClassified,
      response: errorBody,
    });
    expect(typeof result.errorKind).toBe('string');
    expect(result.errorKind.length).toBeGreaterThan(0);
    expect(typeof result.errorMessage).toBe('string');
    expect(result.errorMessage.length).toBeGreaterThan(0);
  });

  test('classifies non-ok plain-text/HTML error bodies and omits response when not JSON', async () => {
    const req = buildRequest('answer', { question: 'Hello' });
    const raw = '<html>502 Bad Gateway</html>';
    const expectedClassified = classifyAnthropicError(502, raw);

    const result = await send(req, {
      apiKey: 'sk-ant-test-key',
      fetch: async () => ({ ok: false, status: 502, text: async () => raw }),
    });

    expect(result).toEqual({
      ok: false,
      outcome: 'http_error',
      status: 502,
      errorKind: expectedClassified.kind,
      errorMessage: formatAnthropicError(expectedClassified),
      classified: expectedClassified,
      response: undefined,
    });
  });

  test('classifies non-ok responses when only res.json() is available', async () => {
    const req = buildRequest('answer', { question: 'Hello' });
    const errorBody = {
      type: 'error',
      error: { type: 'authentication_error', message: 'invalid x-api-key' },
    };
    const expectedClassified = classifyAnthropicError(401, errorBody);

    const result = await send(req, {
      apiKey: 'sk-ant-bad-key',
      fetch: async () => ({ ok: false, status: 401, json: async () => errorBody }),
    });

    expect(result).toEqual({
      ok: false,
      outcome: 'http_error',
      status: 401,
      errorKind: expectedClassified.kind,
      errorMessage: formatAnthropicError(expectedClassified),
      classified: expectedClassified,
      response: errorBody,
    });
  });

  test('handles unreadable non-ok response bodies gracefully via classifyAnthropicError', async () => {
    const req = buildRequest('answer', { question: 'Hello' });
    const expectedClassified = classifyAnthropicError(503, '');

    const result = await send(req, {
      apiKey: 'sk-ant-test-key',
      fetch: async () => ({
        ok: false,
        status: 503,
        text: async () => {
          throw new Error('stream aborted');
        },
      }),
    });

    expect(result).toEqual({
      ok: false,
      outcome: 'http_error',
      status: 503,
      errorKind: expectedClassified.kind,
      errorMessage: formatAnthropicError(expectedClassified),
      classified: expectedClassified,
      response: undefined,
    });
  });

  test('returns bad_body for 200 responses with unparsable, empty, unreadable, or primitive bodies', async () => {
    const req = buildRequest('answer', { question: 'Hello' });

    const cases = [
      { ok: true, status: 200, text: async () => 'not valid json' },
      { ok: true, status: 200, text: async () => '' },
      { ok: true, status: 200, text: async () => '"plain string"' },
      { ok: true, status: 200, text: async () => 'null' },
      {
        ok: true,
        status: 200,
        text: async () => {
          throw new Error('body read failed');
        },
      },
      {
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('invalid json');
        },
      },
      { ok: true, status: 200, json: async () => 42 },
    ];

    for (const res of cases) {
      const result = await send(req, {
        apiKey: 'sk-ant-test-key',
        fetch: async () => res,
      });
      expect(result).toEqual({ ok: false, outcome: 'bad_body', status: 200 });
    }
  });
});

describe('parseResponse', () => {
  test('parses valid structured choices across all intents and ignores non-text blocks', () => {
    for (const intent of INTENTS) {
      const response = {
        stop_reason: 'end_turn',
        content: [
          { type: 'thinking', thinking: 'internal reasoning' },
          null,
          { type: 'text', text: 999 },
          { type: 'text', text: `{"intent":"${intent}",` },
          { type: 'text', text: '"fact_ids":["f.1","f.2"],"confidence":"high"}' },
        ],
      };

      expect(parseResponse(response)).toEqual({
        ok: true,
        intent,
        factIds: ['f.1', 'f.2'],
        confidence: 'high',
      });
    }

    expect(
      parseResponse({
        stop_reason: 'end_turn',
        content: [
          { type: 'text', text: JSON.stringify({ intent: 'needs_person', fact_ids: [], confidence: 'low' }) },
        ],
      })
    ).toEqual({
      ok: true,
      intent: 'needs_person',
      factIds: [],
      confidence: 'low',
    });
  });

  test('classifies non-end_turn stop reasons explicitly', () => {
    expect(parseResponse({ stop_reason: 'refusal', content: [] })).toEqual({
      ok: false,
      outcome: 'refusal',
    });
    expect(parseResponse({ stop_reason: 'max_tokens', content: [] })).toEqual({
      ok: false,
      outcome: 'truncated',
    });
    expect(parseResponse({ stop_reason: 'stop_sequence', content: [] })).toEqual({
      ok: false,
      outcome: 'unexpected_stop',
    });
    expect(parseResponse(null)).toEqual({ ok: false, outcome: 'unexpected_stop' });
    expect(parseResponse({})).toEqual({ ok: false, outcome: 'unexpected_stop' });
  });

  test('returns unparsable when content cannot be parsed as JSON', () => {
    expect(parseResponse({ stop_reason: 'end_turn', content: [] })).toEqual({
      ok: false,
      outcome: 'unparsable',
    });
    expect(parseResponse({ stop_reason: 'end_turn', content: null })).toEqual({
      ok: false,
      outcome: 'unparsable',
    });
    expect(
      parseResponse({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Not JSON' }] })
    ).toEqual({ ok: false, outcome: 'unparsable' });
  });

  test('returns schema for invalid shapes, extra keys, bad intents, non-string fact_ids, or bad confidence', () => {
    const invalidPayloads = [
      [],
      null,
      'answer',
      { intent: 'answer', fact_ids: [] },
      { intent: 'answer', fact_ids: [], confidence: 'high', extra: true },
      { intent: 'refund', fact_ids: [], confidence: 'high' },
      { intent: 'answer', fact_ids: 'f.1', confidence: 'high' },
      { intent: 'answer', fact_ids: ['f.1', 42], confidence: 'high' },
      { intent: 'answer', fact_ids: [], confidence: 'medium' },
    ];

    for (const payload of invalidPayloads) {
      const result = parseResponse({
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      });
      expect(result).toEqual({ ok: false, outcome: 'schema' });
    }
  });
});
