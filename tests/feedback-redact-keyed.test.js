/**
 * feedback-redact: keyed values, vendor tokens, JWTs, PEM, userinfo.
 *
 * The reviewer's eight inputs that came back with the secret intact, a control
 * pair per rule (the line that must go, the neighbour that must stay verbatim),
 * the drift check against the engine's pattern table, and the time bound on
 * hostile text. redactFeedbackText feeds the stored feedback row and the PUBLIC
 * feedback-repository issue, and the stored support turn.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { redactFeedbackText: r } = require('../website/app/lib/feedback-redact');

const PEM_BEGIN = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
const PEM_END = '-----END ' + 'RSA PRIVATE KEY-----';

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
    'GitHub Fine-Grained Token': 'github_pat_' + 'a'.repeat(22),
    'OpenAI/Stripe Key': 'sk-' + 'a1'.repeat(16),
    'Stripe Live Key': 'sk_live_' + 'a'.repeat(24),
    'Slack Token': 'xoxb-' + '1234567890-ab',
    'AWS Access Key ID': 'AKIA' + 'A'.repeat(16),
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

describe('feedback redaction: hostile text is bounded', () => {
  const ATTACKS = {
    'a= x 100k': 'a='.repeat(50000),
    'eyJ run': 'eyJ'.repeat(34000),
    'eyJ.': 'eyJ.'.repeat(25000),
    'dotted idents': 'a.'.repeat(50000),
    'password spaces': 'password' + ' '.repeat(100000) + 'x',
    'BEGIN no end': '-----BEGIN X-----'.repeat(6000),
    'scheme://': 'a:/'.repeat(33000),
    'userinfo': 'http://' + 'a:'.repeat(50000),
    'quotes': 'k="'.repeat(33000),
    'long base64 lines': ('A'.repeat(99) + '\n').repeat(1000),
  };
  for (const [name, text] of Object.entries(ATTACKS)) {
    it(`${name} returns fast`, () => {
      const t0 = process.hrtime.bigint();
      const out = r(text);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      assert.ok(ms < 500, `${name} took ${ms}ms`);
      assert.ok(out === null || out.length <= 1000);
    });
  }
});

// ---- Second review: shapes that came back intact, by class ----------------
// Every fixture is built at runtime from pieces (the host's push hook and our
// own scanner react to a real-looking credential in a diff), and every secret
// is an obviously fake value.
const V = 'hunter2x';
const Z = 'Zq9xTr4m';
const GH = (p) => 'gh' + p + '_' + 'a'.repeat(36);
const SLACK = (p) => 'xox' + p + '-' + '1234567890-abcdefgh';

// [input, the secret that must not survive]
const MUST_GO = [
  // the 14 values the review saw intact
  ['password is ' + V, V], ['--password ' + V, V], ['-u admin:' + V, V], ['pw: ' + V, V],
  ['Cookie: session=' + Z + '; other=1', Z], ['sid=' + Z, Z], ['sessionid=' + Z, Z], ['csrf=' + Z, Z],
  ['otp: 482913', '482913'], ['pin: 482913', '482913'], ['jwt: ' + Z, Z], ['pat=' + Z, Z],
  ['Bearer short', 'short'], ['x' + 'sk_live_' + 'abcdefgh12', 'abcdefgh12'],
  // headers
  ['Authorization: Bearer ' + 'a'.repeat(5), 'aaaaa'], ['Authorization: Bearer ' + 'b'.repeat(300), 'bbbbbbbbbb'],
  ['Authorization: Basic ' + 'dXNlcjpodW50ZXIy', 'dXNlcjpo'], ['authorization=Basic dXNlcjpodW50ZXIy', 'dXNlcjpo'],
  // connection URLs
  ['postgres://u:' + V + '@h/db', V], ['postgresql://u:' + V + '@h/db', V], ['mysql://u:' + V + '@h/db', V],
  ['mongodb://u:' + V + '@h/db', V], ['mongodb+srv://u:' + V + '@h/db', V], ['redis://u:' + V + '@h:6379', V],
  ['amqp://u:' + V + '@h/v', V], ['redis://:' + V + '@h:6379', V], ['postgres://u:' + Z + '/xTr4m@h/db', 'xTr4m'],
  ['mongodb+srv://u:p' + '@' + V + '@cluster/db', V], ['postgres://u:' + V + '@h/db?x=1', V],
  // CLI flags
  ['--password=' + V, V], ['--token ' + V, V], ['--secret ' + V, V], ['--api-key ' + V, V], ['--api-key=' + V, V],
  ['mysql -u root -p ' + V + ' db', V], ['mysql -u root -p' + V, V], ['redis-cli -p ' + V, V], ['sshpass -p ' + V + ' ssh h', V],
  ['mongo -p ' + V, V], ['curl -u user:' + V + ' https://h/x', V], ['curl --user user:' + V + ' https://h', V],
  ['export NAME_TOKEN=' + V, V], ['export NAME_TOKEN="' + V + '"', V],
  // values in YAML, single quotes and backticks
  ['password: ' + V, V], ["password: '" + V + " two'", V], ['password: `' + V + ' two`', V], ['secret: `' + V + '`', V], ["token='" + V + "'", V],
  // prose
  ['password was ' + V, V], ['the token is ' + V, V], ['my secret is ' + V + '.', V], ['password is "' + V + ' two"', V],
  // vendors
  [GH('p'), 'aaaaaaaaaaaa'], [GH('o'), 'aaaaaaaaaaaa'], [GH('s'), 'aaaaaaaaaaaa'], [GH('u'), 'aaaaaaaaaaaa'],
  ['github_pat_' + 'a'.repeat(30), 'aaaaaaaaaa'], [SLACK('b'), '1234567890'], [SLACK('p'), '1234567890'], [SLACK('a'), '1234567890'],
  [SLACK('r'), '1234567890'], [SLACK('s'), '1234567890'], ['sk_live_' + 'abcdefgh1234', 'abcdefgh'], ['rk_live_' + 'abcdefgh1234', 'abcdefgh'],
  ['sk_test_' + 'abcdefgh1234', 'abcdefgh'], ['AKIA' + 'ABCDEFGHIJKLMNOP', 'ABCDEFGHIJ'], ['AIza' + 'Sy' + 'a'.repeat(33), 'aaaaaaaaaa'],
  ['sk-' + 'a1b2c3d4e5'.repeat(2), 'a1b2c3d4e5'], ['gtmcp_' + 'a1b2c3d4e5'.repeat(2), 'a1b2c3d4e5'],
  // URL queries
  ['https://h/x?token=' + V, V], ['https://h/x?a=1&access_token=' + V, V], ['https://h/x?a=1&api_key=' + V, V], ['https://h/x?a=1&sig=' + V, V],
  // key names
  ['apiKey = ' + V, V], ['api-key: ' + V, V], ['API_KEY=' + V, V], ['secretKey: ' + V, V], ['access_token=' + V, V], ['refresh_token: ' + V, V],
  ['auth=' + V, V], ['authorization: ' + V, V], ['pwd=' + V, V], ['passwd=' + V, V], ['passphrase: ' + V, V], ['private_key=' + V, V],
  ['session: ' + V, V], ['xsrf=' + V, V], ['jwt=' + V, V], ['cookie: a=' + V + '; b=2', V],
];

// The quiet side: each of these must come back byte for byte.
const MUST_STAY = [
  'keyboard', 'tokenizer', 'secretary', 'passport', 'authority', 'author', 'monkey', 'passenger', 'passed', 'pinned', 'pinch', 'spin',
  'patch', 'pattern', 'session started', 'key={item.id}', 'const token = tokens[i]', 'tokenBucket.take()', 'page=2',
  'the password field is required', 'password is required', 'token is missing', 'pin the dependency', 'hardcoded password in src/x.js:12',
  '| rule | file | line |', '| auth | src/auth/login.js | 12 |', 'see src/auth/login.js:12: bad', 'src/auth.js:12: bad', 'a path /auth/ here', 'inside the box',
  'commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b landed', 'id 123e4567-e89b-12d3-a456-426614174000 here', 'password was wrong', 'token is not set',
  'the pin is too weak', 'secret is expired', 'Basic usage guide', 'the bearer token header', 'use the --token flag', 'mysql -h host -P 3306',
  'const s = session.get()', 'user = getUser(token)',
];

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

describe('feedback redaction: 1 MB adversarial input is bounded', () => {
  const MB = 1 << 20;
  const fill = (unit) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const B64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkwKy8=';
  const ATTACKS = {
    '=': fill('='), ':': fill(':'), '-': fill('-'), "'": fill("'"), '"': fill('"'), '`': fill('`'), base64: fill(B64),
    'a=': fill('a='), 'Bearer ': fill('Bearer '), '://': fill('://'), 'a://b:': fill('a://b:'), 'redis://:': fill('redis://:'),
    'password is ': fill('password is '), '--password ': fill('--password '), 'mysql -p ': fill('mysql -p '), 'curl -u a:': fill('curl -u a:'),
    'x@': fill('x@'), '?token=': fill('?token='), 'sk-': fill('sk-'), 'xsk_live_': fill('xsk_live_'), 'key=\n': fill('key=\n'),
    'Cookie: ': fill('Cookie: '), 'spaces after key': 'password' + ' '.repeat(MB),
  };
  let slowest = 0;
  for (const [name, text] of Object.entries(ATTACKS)) {
    it(`${name} under 500 ms`, () => {
      const t0 = process.hrtime.bigint();
      const out = r(text);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      slowest = Math.max(slowest, ms);
      assert.ok(ms < 500, `${name} took ${ms}ms`);
      assert.ok(out === null || out.length <= 1000);
    });
  }
  it('reports the slowest', () => console.log(`# slowest adversarial input: ${slowest.toFixed(1)} ms`));
});
