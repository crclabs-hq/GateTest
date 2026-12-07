import { describe, expect, test } from 'bun:test';
import {
  REDACT_RULES,
  LOG_REDACT_RULES,
  redactText,
  redactTextWithCount,
  redactObject,
  containsSecretShape,
  redactForLog,
} from '../core/redact.js';

const ANTHROPIC_KEY = 'sk-ant-api03-' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
const ANTHROPIC_ADMIN_KEY = 'sk-ant-admin01-' + 'X'.repeat(20);
const OPENAI_KEY = 'sk-proj-' + 'A'.repeat(24);
const OPENAI_SVC_KEY = 'sk-svcacct-' + 'b'.repeat(20);
const STRIPE_LIVE_KEY = 'sk_live_' + '1234567890abcdef';
const STRIPE_RESTRICTED_KEY = 'rk_live_' + 'AbCdEf12345678901234';
const STRIPE_TEST_PK = 'pk_test_' + '1234567890abcdef';
const WEBHOOK_SECRET = 'whsec_' + '12345678abcd';
const AWS_AKIA = 'AKIA' + '0123456789ABCDEF';
const AWS_ASIA = 'ASIA' + 'FEDCBA9876543210';
const AWS_SECRET_VAL = 'aB1/+='.repeat(6) + 'ab';
const GITHUB_PAT_CLASSIC = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0';
const GITHUB_PAT_FINE = 'github_pat_' + 'a1B2_'.repeat(5);
const GITLAB_TOKEN = 'glpat-' + 'x'.repeat(20);
const SLACK_TOKEN = 'xoxb-' + '123456-7890ab';
const NPM_TOKEN = 'npm_' + 'z'.repeat(20);
const GATETEST_MCP_TOKEN = 'gtmcp_' + 'Ab12Cd34';
const GOOGLE_API_KEY = 'AIza' + 'A'.repeat(35);
const HF_TOKEN = 'hf_' + 'H'.repeat(20);
const SAMPLE_JWT = 'eyJ' + 'hbGciOiJIUzI1' + '.' + 'c3ViIjoiMTI' + '.' + 'SflKxwRJ';
const PEM_FULL = '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQE\n-----END ' + 'RSA PRIVATE KEY-----';
const PEM_HEADER_ONLY = '-----BEGIN ' + 'EC PRIVATE KEY-----';

describe('REDACT_RULES and LOG_REDACT_RULES tables', () => {
  test('rule tables are frozen and every rule has kind, global RegExp, and replace string', () => {
    expect(Object.isFrozen(REDACT_RULES)).toBe(true);
    expect(Object.isFrozen(LOG_REDACT_RULES)).toBe(true);
    expect(REDACT_RULES.length).toBeGreaterThan(0);
    expect(LOG_REDACT_RULES.length).toBeGreaterThan(0);

    for (const rule of [...REDACT_RULES, ...LOG_REDACT_RULES]) {
      expect(typeof rule.kind).toBe('string');
      expect(rule.kind.length).toBeGreaterThan(0);
      expect(rule.re).toBeInstanceOf(RegExp);
      expect(rule.re.global).toBe(true);
      expect(typeof rule.replace).toBe('string');
    }
  });
});

describe('redactText and redactTextWithCount', () => {
  test('redacts every supported secret class with the expected placeholder', () => {
    const cases = [
      ['full PEM block', PEM_FULL, '[REDACTED:pem_private_key]'],
      ['standalone PEM header', `prefix ${PEM_HEADER_ONLY} suffix`, 'prefix [REDACTED:pem_private_key] suffix'],
      ['Anthropic API key (precedes OpenAI rule)', ANTHROPIC_KEY, '[REDACTED:anthropic_key]'],
      ['Anthropic admin key', ANTHROPIC_ADMIN_KEY, '[REDACTED:anthropic_key]'],
      ['Stripe live secret key', STRIPE_LIVE_KEY, '[REDACTED:stripe_key]'],
      ['Stripe live restricted key', STRIPE_RESTRICTED_KEY, '[REDACTED:stripe_key]'],
      ['Stripe webhook secret', WEBHOOK_SECRET, '[REDACTED:webhook_secret]'],
      ['OpenAI project key', OPENAI_KEY, '[REDACTED:openai_key]'],
      ['OpenAI service account key', OPENAI_SVC_KEY, '[REDACTED:openai_key]'],
      ['AWS AKIA key ID', AWS_AKIA, '[REDACTED:aws_access_key]'],
      ['AWS ASIA key ID', AWS_ASIA, '[REDACTED:aws_access_key]'],
      [
        'AWS secret access key assignment preserving quotes',
        `AWS_SECRET_ACCESS_KEY="${AWS_SECRET_VAL}"`,
        'AWS_SECRET_ACCESS_KEY="[REDACTED:aws_secret_key]"',
      ],
      ['GitHub classic token', GITHUB_PAT_CLASSIC, '[REDACTED:github_token]'],
      ['GitHub fine-grained PAT', GITHUB_PAT_FINE, '[REDACTED:github_token]'],
      ['GitLab token', GITLAB_TOKEN, '[REDACTED:gitlab_token]'],
      ['Slack token', SLACK_TOKEN, '[REDACTED:slack_token]'],
      ['npm token', NPM_TOKEN, '[REDACTED:npm_token]'],
      ['GateTest MCP token', GATETEST_MCP_TOKEN, '[REDACTED:gatetest_mcp_token]'],
      ['Google API key', GOOGLE_API_KEY, '[REDACTED:google_api_key]'],
      ['HuggingFace token', HF_TOKEN, '[REDACTED:huggingface_token]'],
      ['Authorization Bearer header', 'Authorization: Bearer shorttok', 'Authorization: Bearer [REDACTED:auth_header]'],
      ['Authorization Basic header', 'authorization="Basic dXNlcjpwYXNz"', 'authorization="Basic [REDACTED:auth_header]"'],
      ['standalone long Bearer token', `Bearer ${'a'.repeat(24)}`, 'Bearer [REDACTED:auth_header]'],
      ['standalone long Basic token', 'Basic dXNlcjpwYXNzd29yZDEyMzQ1', 'Basic [REDACTED:auth_header]'],
      ['three-segment JWT', SAMPLE_JWT, '[REDACTED:jwt]'],
      [
        'URL with embedded credentials',
        'postgres://alice:supersecret@db.internal:5432/app',
        'postgres://[REDACTED:url_credentials]@db.internal:5432/app',
      ],
    ];

    for (const [, input, expected] of cases) {
      const result = redactTextWithCount(input);
      expect(result.text).toBe(expected);
      expect(result.count).toBe(1);
      expect(redactText(input)).toBe(expected);
    }
  });

  test('counts multiple secrets in a single string and is idempotent on redacted output', () => {
    const input = `keys: ${AWS_AKIA}, ${GITHUB_PAT_CLASSIC}, ${SAMPLE_JWT}, ${GATETEST_MCP_TOKEN}`; 
    const first = redactTextWithCount(input);
    expect(first.count).toBe(4);
    expect(first.text).toBe(
      'keys: [REDACTED:aws_access_key], [REDACTED:github_token], [REDACTED:jwt], [REDACTED:gatetest_mcp_token]'
    );

    const second = redactTextWithCount(first.text);
    expect(second).toEqual({ text: first.text, count: 0 });
  });

  test('does not double-redact a typed key inside an Authorization Bearer header', () => {
    const result = redactTextWithCount(`Authorization: Bearer ${OPENAI_KEY}`);
    expect(result).toEqual({
      text: 'Authorization: Bearer [REDACTED:openai_key]',
      count: 1,
    });
    expect(redactTextWithCount(result.text)).toEqual({
      text: 'Authorization: Bearer [REDACTED:openai_key]',
      count: 0,
    });
  });

  test('leaves clean source code and non-secret lookalikes intact', () => {
    const safeInputs = [
      'const apiKey = getConfig(); const url = "https://example.com:8443/v1";',
      '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhki\n-----END CERTIFICATE-----',
      `prefix_${SAMPLE_JWT}`,
      'Bearer short',
      STRIPE_TEST_PK,
      'Cookie: session=abc123',
    ];

    for (const input of safeInputs) {
      expect(redactTextWithCount(input)).toEqual({ text: input, count: 0 });
    }
  });

  test('handles null, undefined, empty strings, and non-string values safely', () => {
    expect(redactTextWithCount(null)).toEqual({ text: '', count: 0 });
    expect(redactTextWithCount(undefined)).toEqual({ text: '', count: 0 });
    expect(redactTextWithCount('')).toEqual({ text: '', count: 0 });
    expect(redactTextWithCount(12345)).toEqual({ text: '12345', count: 0 });
    expect(redactTextWithCount({ toString: () => `tok=${GATETEST_MCP_TOKEN}` })).toEqual({
      text: 'tok=[REDACTED:gatetest_mcp_token]',
      count: 1,
    });
  });
});

describe('containsSecretShape', () => {
  test('returns true for recognized secrets and remains stable across repeated calls', () => {
    const sample = `token=${SLACK_TOKEN}`;
    expect(containsSecretShape(sample)).toBe(true);
    expect(containsSecretShape(sample)).toBe(true);
    expect(containsSecretShape(redactText(sample))).toBe(false);
  });

  test('returns false for empty, non-string, and clean inputs', () => {
    expect(containsSecretShape('')).toBe(false);
    expect(containsSecretShape(null)).toBe(false);
    expect(containsSecretShape(undefined)).toBe(false);
    expect(containsSecretShape(42)).toBe(false);
    expect(containsSecretShape({ token: SLACK_TOKEN })).toBe(false);
    expect(containsSecretShape('plain non-sensitive log message')).toBe(false);
  });
});

describe('redactObject', () => {
  test('deeply redacts nested objects and arrays without mutating the input', () => {
    const original = {
      dsn: 'https://user:p4ss@example.com/db',
      nested: { tokens: [GITHUB_PAT_CLASSIC, 'safe'], count: 2, active: true, empty: null },
    };
    const snapshot = structuredClone(original);

    const redacted = redactObject(original);
    expect(redacted).toEqual({
      dsn: 'https://[REDACTED:url_credentials]@example.com/db',
      nested: { tokens: ['[REDACTED:github_token]', 'safe'], count: 2, active: true, empty: null },
    });
    expect(original).toEqual(snapshot);
  });

  test('redacts Error name, message, stack, code, and nested cause', () => {
    const cause = new Error(`upstream ${NPM_TOKEN}`);
    cause.stack = `Error: upstream ${NPM_TOKEN}\n    at fetch (/app/client.js:12:3)`;
    const err = new Error(`request failed with ${OPENAI_KEY}`);
    err.name = `AuthError(${GATETEST_MCP_TOKEN})`;
    err.stack = `AuthError: request failed with ${OPENAI_KEY}\n    at call (/app/api.js:42:9)`;
    err.code = `ERR_${AWS_AKIA}`;
    err.cause = cause;

    const redacted = redactObject(err);
    expect(redacted).toEqual({
      name: 'AuthError([REDACTED:gatetest_mcp_token])',
      message: 'request failed with [REDACTED:openai_key]',
      stack: 'AuthError: request failed with [REDACTED:openai_key]\n    at call (/app/api.js:42:9)',
      code: 'ERR_[REDACTED:aws_access_key]',
      cause: {
        name: 'Error',
        message: 'upstream [REDACTED:npm_token]',
        stack: 'Error: upstream [REDACTED:npm_token]\n    at fetch (/app/client.js:12:3)',
      },
    });
    expect(err.message).toContain(OPENAI_KEY);
  });

  test('handles circular object and array references without throwing', () => {
    const obj = { secret: HF_TOKEN };
    obj.self = obj;
    const redactedObj = redactObject(obj);
    expect(redactedObj.secret).toBe('[REDACTED:huggingface_token]');
    expect(redactedObj.self).toBe('[Circular]');

    const arr = [GITLAB_TOKEN];
    arr.push(arr);
    const redactedArr = redactObject(arr);
    expect(redactedArr).toEqual(['[REDACTED:gitlab_token]', '[Circular]']);
  });

  test('returns null, undefined, and non-string primitives unchanged', () => {
    expect(redactObject(null)).toBeNull();
    expect(redactObject(undefined)).toBeUndefined();
    expect(redactObject(123)).toBe(123);
    expect(redactObject(false)).toBe(false);
  });
});

describe('redactForLog', () => {
  test('scrubs Cookie headers, spaced URL passwords, short Bearer/Basic tokens, JSON/query secrets, and test Stripe keys', () => {
    expect(
      redactForLog('Cookie: sid=abc123; csrf=xyz\r\nSet-Cookie: session=def456; HttpOnly\r\nX-Req: ok')
    ).toBe('Cookie: [REDACTED:cookie_header]\r\nSet-Cookie: [REDACTED:cookie_header]\r\nX-Req: ok');

    expect(redactForLog('https://alice:pass with spaces@db.example.com/app')).toBe(
      'https://[REDACTED:url_credentials]@db.example.com/app'
    );

    expect(redactForLog('Bearer short123 and Basic dXNlcjpw')).toBe(
      'Bearer [REDACTED:auth_header] and Basic [REDACTED:auth_header]'
    );

    expect(redactForLog('{"password":"mySecret99","api_key":"abc12345","user":"alice"}')).toBe(
      '{"password":"[REDACTED:credential]","api_key":"[REDACTED:credential]","user":"alice"}'
    );

    expect(redactForLog('GET /hook?token=secret999&page=2')).toBe(
      'GET /hook?token=[REDACTED:credential]&page=2'
    );

    expect(redactForLog(`stripe=${STRIPE_TEST_PK}`)).toBe('stripe=[REDACTED:stripe_key]');
    expect(redactForLog('Authorization: Bearer shorttok')).toBe('Authorization: Bearer [REDACTED:auth_header]');
  });

  test('strips ANSI escapes and non-newline control chars before matching so split secrets are caught', () => {
    const splitSecret = 'gtmcp_\x1b[31mAb12\x1b[0m\x00Cd34\tline1\nline2';
    expect(redactForLog(splitSecret)).toBe('[REDACTED:gatetest_mcp_token]\tline1\nline2');
  });

  test('scrubs truncated PEM private key payloads without an END marker', () => {
    const truncatedPem = `err: ${PEM_HEADER_ONLY}\nMIIEpAIBAAKCAQEA1234567890abcdef`;
    expect(redactForLog(truncatedPem)).toBe('err: [REDACTED:pem_private_key]');
  });

  test('formats Error inputs using stack with fallback to message', () => {
    const errWithStack = new Error(`boom ${GITHUB_PAT_CLASSIC}`);
    errWithStack.stack = `Error: boom ${GITHUB_PAT_CLASSIC}\n    at main (/app/index.js:1:1)`;
    expect(redactForLog(errWithStack)).toBe(
      'Error: boom [REDACTED:github_token]\n    at main (/app/index.js:1:1)'
    );

    const errWithoutStack = new Error(`boom ${GATETEST_MCP_TOKEN}`);
    errWithoutStack.stack = '';
    expect(redactForLog(errWithoutStack)).toBe('boom [REDACTED:gatetest_mcp_token]');
  });

  test('handles empty/null inputs and caps output length with safe maxLen fallback', () => {
    expect(redactForLog(null)).toBe('');
    expect(redactForLog(undefined)).toBe('');
    expect(redactForLog('')).toBe('');

    const longText = 'x'.repeat(700);
    expect(redactForLog(longText).length).toBe(500);
    expect(redactForLog('abcdef', 3)).toBe('abc');
    expect(redactForLog('abcdef', 3.9)).toBe('abc');
    expect(redactForLog('abcdef', 0)).toBe('');
    expect(redactForLog(longText, -10).length).toBe(500);
    expect(redactForLog(longText, Number.NaN).length).toBe(500);
    expect(redactForLog(longText, Number.POSITIVE_INFINITY).length).toBe(500);
  });
});
