import { describe, expect, test } from 'bun:test';
import {
  KIND_KEY_INVALID,
  KIND_OUT_OF_CREDIT,
  KIND_RATE_LIMITED,
  KIND_BAD_REQUEST,
  KIND_OVERLOADED,
  KIND_DOWN,
  KIND_UNKNOWN,
  classifyAnthropicError,
  formatAnthropicError,
} from '../anthropic-error.js';

describe('anthropic-error constants', () => {
  test('exports stable error kind identifiers', () => {
    expect(KIND_KEY_INVALID).toBe('key-invalid');
    expect(KIND_OUT_OF_CREDIT).toBe('out-of-credit');
    expect(KIND_RATE_LIMITED).toBe('rate-limited');
    expect(KIND_BAD_REQUEST).toBe('bad-request');
    expect(KIND_OVERLOADED).toBe('overloaded');
    expect(KIND_DOWN).toBe('api-down');
    expect(KIND_UNKNOWN).toBe('unknown');
  });
});

describe('classifyAnthropicError', () => {
  test('classifies 401 as key-invalid', () => {
    const result = classifyAnthropicError(401, 'authentication failed');
    expect(result).toEqual({
      kind: KIND_KEY_INVALID,
      status: 401,
      message: 'Anthropic API key is invalid or revoked.',
      action:
        'Generate a new key at https://console.anthropic.com/settings/keys and update ANTHROPIC_API_KEY in your environment.',
      raw: 'authentication failed',
    });
  });

  test('401 takes precedence over credit exhaustion wording in the body', () => {
    const result = classifyAnthropicError(401, 'credit_balance_too_low');
    expect(result.kind).toBe(KIND_KEY_INVALID);
    expect(result.status).toBe(401);
  });

  test('classifies 402 as out-of-credit', () => {
    const result = classifyAnthropicError(402, 'payment required');
    expect(result).toEqual({
      kind: KIND_OUT_OF_CREDIT,
      status: 402,
      message: 'Anthropic credit balance exhausted — top up to resume AI features.',
      action: 'Add credit at https://console.anthropic.com/settings/billing.',
      raw: 'payment required',
    });
  });

  test.each([
    ['credit_balance_too_low', '{"error":{"message":"credit_balance_too_low"}}'],
    ['credit balance with space', 'Your credit balance is too low to access the API'],
    ['insufficient_credit', 'insufficient_credit'],
    ['insufficient credit with space', 'Account has insufficient credit'],
    ['out_of_credit', 'out_of_credit'],
    ['out of credit with space', 'Workspace is out of credit'],
    ['case-insensitive match', 'ERROR: CREDIT_BALANCE_TOO_LOW'],
  ])('classifies 400 with %s body as out-of-credit', (_label, body) => {
    const result = classifyAnthropicError(400, body);
    expect(result.kind).toBe(KIND_OUT_OF_CREDIT);
    expect(result.status).toBe(400);
    expect(result.action).toBe('Add credit at https://console.anthropic.com/settings/billing.');
  });

  test('classifies 400 with credit error inside an object body as out-of-credit', () => {
    const result = classifyAnthropicError(400, {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'Your credit balance is too low' },
    });
    expect(result.kind).toBe(KIND_OUT_OF_CREDIT);
    expect(result.raw).toContain('credit balance is too low');
  });

  test('classifies 429 as rate-limited', () => {
    const result = classifyAnthropicError(429, 'too many requests');
    expect(result).toEqual({
      kind: KIND_RATE_LIMITED,
      status: 429,
      message: 'Anthropic rate limit hit — too many requests.',
      action:
        'Retry after a short delay, or request a higher rate limit at https://console.anthropic.com/settings/limits.',
      raw: 'too many requests',
    });
  });

  test('classifies 400 without credit exhaustion wording as bad-request', () => {
    const result = classifyAnthropicError(400, 'context length exceeded');
    expect(result).toEqual({
      kind: KIND_BAD_REQUEST,
      status: 400,
      message: 'Anthropic rejected the request as malformed.',
      action:
        'Likely a context-window overflow or a prompt-content policy refusal. Inspect the raw body.',
      raw: 'context length exceeded',
    });
  });

  test('classifies 529 as overloaded before generic 5xx', () => {
    const result = classifyAnthropicError(529, 'overloaded_error');
    expect(result).toEqual({
      kind: KIND_OVERLOADED,
      status: 529,
      message: 'Anthropic API is overloaded right now.',
      action: 'Retry with exponential backoff. Check https://status.anthropic.com.',
      raw: 'overloaded_error',
    });
  });

  test.each([500, 502, 503, 504, 599])('classifies %i as api-down', (status) => {
    const result = classifyAnthropicError(status, 'upstream unavailable');
    expect(result).toEqual({
      kind: KIND_DOWN,
      status,
      message: 'Anthropic API is temporarily down or returned a 5xx.',
      action: 'Retry shortly. Check https://status.anthropic.com.',
      raw: 'upstream unavailable',
    });
  });

  test.each([403, 404, 418, 600])('classifies unexpected status %i as unknown', (status) => {
    const result = classifyAnthropicError(status, 'unexpected response');
    expect(result).toEqual({
      kind: KIND_UNKNOWN,
      status,
      message: `Anthropic returned an unexpected ${status}.`,
      action: null,
      raw: 'unexpected response',
    });
  });
});

describe('body sanitization, bounding, and redaction', () => {
  test('handles omitted, null, and undefined bodies as empty raw string', () => {
    expect(classifyAnthropicError(500).raw).toBe('');
    expect(classifyAnthropicError(500, null).raw).toBe('');
    expect(classifyAnthropicError(500, undefined).raw).toBe('');
  });

  test('serializes Error instances, plain objects, circular objects, and primitives safely', () => {
    expect(classifyAnthropicError(500, new Error('socket hang up')).raw).toBe(
      'Error: socket hang up',
    );
    expect(classifyAnthropicError(400, { code: 'invalid_payload' }).raw).toBe(
      '{"code":"invalid_payload"}',
    );

    const circular = { name: 'loop' };
    circular.self = circular;
    expect(classifyAnthropicError(500, circular).raw).toBe('[object Object]');

    expect(classifyAnthropicError(500, 12345).raw).toBe('12345');
    expect(classifyAnthropicError(500, false).raw).toBe('false');
  });

  test('truncates raw to 200 chars while still inspecting up to 4096 chars for credit exhaustion', () => {
    const bodyWithinWindow = `${'x'.repeat(300)} credit_balance_too_low`;
    const creditResult = classifyAnthropicError(400, bodyWithinWindow);
    expect(creditResult.kind).toBe(KIND_OUT_OF_CREDIT);
    expect(creditResult.raw.length).toBeLessThanOrEqual(200);

    const bodyPastWindow = `${'x'.repeat(4200)} credit_balance_too_low`;
    const badRequestResult = classifyAnthropicError(400, bodyPastWindow);
    expect(badRequestResult.kind).toBe(KIND_BAD_REQUEST);
    expect(badRequestResult.raw.length).toBeLessThanOrEqual(200);
  });

  test('redacts Anthropic API keys embedded in upstream error payloads', () => {
    const fakeKey =
      'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-abcdefghijklAA';
    const result = classifyAnthropicError(401, `Rejected credential ${fakeKey}`);
    expect(result.kind).toBe(KIND_KEY_INVALID);
    expect(result.raw).not.toContain(fakeKey);
  });
});

describe('formatAnthropicError', () => {
  test('joins message and action with a single space when action is present', () => {
    const classified = classifyAnthropicError(429, 'slow down');
    expect(formatAnthropicError(classified)).toBe(
      'Anthropic rate limit hit — too many requests. Retry after a short delay, or request a higher rate limit at https://console.anthropic.com/settings/limits.',
    );
  });

  test('returns message alone when action is null or empty', () => {
    const unknown = classifyAnthropicError(418, 'teapot');
    expect(formatAnthropicError(unknown)).toBe('Anthropic returned an unexpected 418.');

    expect(
      formatAnthropicError({
        kind: KIND_UNKNOWN,
        status: 418,
        message: 'Custom message.',
        action: '',
        raw: '',
      }),
    ).toBe('Custom message.');
  });
});
