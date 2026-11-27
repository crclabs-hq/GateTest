/**
 * feedback-redact: keyed values, vendor tokens, JWTs, PEM, userinfo.
 *
 * The reviewer's eight inputs that came back with the secret intact, a control
 * pair per rule (the line that must go, the neighbour that must stay verbatim),
 * and the drift check against the engine's pattern table (the third review's shapes are in
 * feedback-redact-keyed-third.test.js, the growth bounds in feedback-redact-growth*.test.js). redactFeedbackText feeds the stored feedback row and the PUBLIC
 * feedback-repository issue, and the stored support turn.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { redactFeedbackText: r } = require('../website/app/lib/feedback-redact');

const { PEM_BEGIN, PEM_END, V, MUST_GO, MUST_STAY } = require('./helpers/feedback-redact-cases');

function gone(input, secret) {
  const out = r(input);
  assert.ok(!out.includes(secret), `leaked ${secret} in: ${out}`);
  assert.match(out, /\[redacted/, out);
  return out;
}

describe('feedback redaction: the eight reviewer inputs', () => {
  it('1 prefixed identifier: DB_PASSWORD = "..."', () => {
    gone('src/a.js:12: DB_PASSWORD = "hunter2hunter2"', 'hunter2');
  });
  it('2 quote between key and colon: "password": "..."', () => {
    gone('src/a.js:12: "password": "hunter2hunter2"', 'hunter2');
  });
  it('3 descriptive form: password "..."', () => {
    gone('Found hardcoded password "Tr0ub4dor&3x"', 'Tr0ub4dor');
    gone("the secret 'abc' is real", 'abc');
  });
  it('4 pass=value', () => {
    gone('pass=hunter22', 'hunter22');
  });
  it('5 short values', () => {
    gone('client_secret: "abcd"', 'abcd');
    gone('token=x', 'token=x');
  });
  it('6 vendor prefix under a bare key and alone', () => {
    gone('STRIPE_WEBHOOK=whsec_abcdefghijklmnop', 'whsec_');
    gone('see whsec_abcdefghijklmnop here', 'whsec_');
  });
  it('7 JWT with a short or missing signature', () => {
    gone('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc', 'eyJ');
    gone('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'eyJ');
  });
  it('8 PEM header alone, and a body split across lines', () => {
    gone(`src/k.pem:1: ${PEM_BEGIN}`, 'BEGIN');
    const out = r(`key:\n${PEM_BEGIN}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nabcDEF123/+xyz==\n${PEM_END}\nafter`);
    assert.ok(!out.includes('MIIE') && !out.includes('abcDEF') && !out.includes('END'), out);
    assert.match(out, /after$/);
    assert.ok(!r(`x ${PEM_BEGIN}\nMIIEvQIBADANBgkq\nmore`).includes('MIIE'), 'unterminated block');
    assert.ok(!r(PEM_END).includes('END'), 'stray END marker');
    gone('A'.repeat(20) + 'bcd1234567890/+EFGHIJKLMN', 'bcd1234567890');
    gone('row\nMIIEvQIBADANBgkqhkiGwBAQEFAASCBKcwggSjAgEAAoIBAQ\nrow', 'MIIEvQ');
    assert.strictEqual(r('short base64 body =='), 'short base64 body ==');
  });
});

describe('feedback redaction: control pairs (the neighbour stays verbatim)', () => {
  const KEEP = [
    'const passed = tests.filter(ok).length',
    'monkey = 3',
    'passenger: "x"',
    'author: "Jane"',
    'tokenBucket.take()',
    'https://example.com/path?page=2',
    'the token bucket refills every second',
    'keyboard: "qwerty"',
    'compass = north',
    'The password field is wrong on this page',
    'Scan took 40s on a 3-file repo, felt slow.',
    'authority = 5',
    'bypass: true',
  ];
  for (const text of KEEP) {
    it(`keeps: ${text}`, () => assert.strictEqual(r(text), text));
  }

  it('segments: snake, kebab, camel and dotted names are matched, not substrings', () => {
    for (const k of ['DB_PASSWORD', 'clientSecret', 'x-api-key', 'config.db.pwd', 'apiKey', 'AUTH_TOKEN', 'privateKey', 'GITHUB_WEBHOOK', 'userCredential', 'passwd']) {
      gone(`${k} = s3cr3t`, 's3cr3t');
    }
  });
  it('documented over-redaction: a bare `key` identifier with a value goes', () => {
    assert.match(r('sort_key = 3'), /\[redacted\]/);
  });
  it('scheme words and nesting: Authorization header, a secret key inside a plain value', () => {
    gone('Authorization: Bearer abc123', 'abc123');
    gone('next=password=zzTop99', 'zzTop99');
    gone('credential: password="s3cr3t!"', 's3cr3t');
    assert.strictEqual(r('next=/home page=2'), 'next=/home page=2');
  });
  it('URL userinfo, including empty user and an @ inside the password', () => {
    gone('postgres://admin:s3cret@db.internal/x', 's3cret');
    gone('redis://:s3cret@cache:6379', 's3cret');
    gone('mongodb+srv://u:p@ss@cluster/db', 'ss@');
    assert.strictEqual(r('https://example.com:8080/a'), 'https://example.com:8080/a');
  });
  it('vendor tokens', () => {
    const toks = [
      'sk_live_' + 'abcdefgh12345678', 'sk_test_' + 'abcdefgh12345678', 'rk_live_' + 'abcdefgh12345678', 'pk_live_' + 'abcdefgh12345678',
      'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2', 'gho_' + 'A1b2C3d4E5f6G7h8I9j0K1l2', 'ghs_' + 'A1b2C3d4E5f6G7h8I9j0K1l2',
      'github_pat_' + '11ABCDEFG0abcdefghijkl', 'AKIA' + 'ABCDEFGHIJKLMNOP', 'ASIA' + 'ABCDEFGHIJKLMNOP',
      'xoxb-' + '123456789012-abcd', 'xoxp-' + '123456789012-abcd', 'gtmcp_' + 'abcdefghij0123456789', 'glpat-' + 'abcdefghij0123456789',
      'npm_' + 'abcdefghijklmnopqrstuvwx',
    ];
    for (const t of toks) assert.strictEqual(r(`see ${t} here`), 'see [redacted] here', t);
    assert.strictEqual(r('the npm_config prefix and glpat- are named in the docs'), 'the npm_config prefix and glpat- are named in the docs');
  });
});

describe('feedback redaction: engine pattern table has no drift', () => {
  const secrets = require('../src/modules/secrets');
  const SAMPLE = {
    'Private Key': PEM_BEGIN,
    'GitHub PAT': 'ghp_' + 'a'.repeat(36),
    'GitHub OAuth Token': 'gho_' + 'a'.repeat(36),
    'GitHub User/Server/Refresh Token': 'ghu_' + 'a'.repeat(36),
    'GitHub Fine-Grained Token': 'github_pat_' + 'a'.repeat(22),
    'OpenAI/Stripe Key': 'sk-' + 'a1'.repeat(16),
    'API Secret Key': 'sk-proj-' + 'a1B2'.repeat(8),
    'Stripe Live Key': 'sk_live_' + 'a'.repeat(24),
    'Stripe Restricted Live Key': 'rk_live_' + 'a'.repeat(24),
    'Stripe Webhook Secret': 'whsec_' + 'a1'.repeat(16),
    'Slack Token': 'xoxb-' + '1234567890-ab',
    'AWS Access Key ID': 'AKIA' + 'A'.repeat(16),
    'npm Access Token': 'npm_' + 'a1'.repeat(18),
    'SendGrid API Key': 'SG.' + 'a1'.repeat(11) + '.' + 'b2'.repeat(21) + 'x',
    'PyPI Upload Token': 'pypi-AgEIcHlwaS5vcmc' + 'a1B2'.repeat(14),
  };
  it('every vendor-shaped type the scanner knows has a sample that the engine matches and this redactor removes', () => {
    const table = secrets.buildSecretPatterns();
    for (const type of secrets.VENDOR_SHAPED_TYPES) {
      assert.ok(SAMPLE[type], `new vendor-shaped type "${type}": add a sample and mirror it in feedback-redact.js`);
      const entry = table.find((p) => p.type === type);
      assert.ok(entry && new RegExp(entry.regex.source).test(SAMPLE[type]), `engine no longer matches the ${type} sample`);
      const out = r(`x ${SAMPLE[type]} y`);
      assert.ok(!out.includes(SAMPLE[type].slice(0, 12)) && !out.includes('BEGIN'), `${type} survived: ${out}`);
    }
  });
});

// ---- Second review: shapes that came back intact, by class (tests/helpers/feedback-redact-cases.js) ----

describe('feedback redaction: every shape the second review named', () => {
  for (const [input, secret] of MUST_GO) {
    it(`redacts: ${input.slice(0, 48).replace(/[A-Za-z0-9]{20,}/g, '...')}`, () => gone(input, secret));
  }
  it('the redaction marker text is unchanged', () => {
    assert.strictEqual(r('pw: ' + V), 'pw: [redacted]');
    assert.strictEqual(r('postgres://u:' + V + '@h/db'), 'postgres://[redacted]@h/db');
  });
});

describe('feedback redaction: the quiet side of the pair, byte for byte', () => {
  for (const text of MUST_STAY) it(`keeps: ${text}`, () => assert.strictEqual(r(text), text));
});

describe('feedback redaction: idempotent (twice equals once)', () => {
  const all = [...MUST_GO.map((c) => c[0]), ...MUST_STAY];
  for (const text of all) it(`stable: ${text.slice(0, 48).replace(/[A-Za-z0-9]{20,}/g, '...')}`, () => {
    const once = r(text);
    assert.strictEqual(r(once), once);
  });
});
