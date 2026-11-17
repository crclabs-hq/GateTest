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

// ---- Third review: code-shaped values, long flags, context hex, rule ids,
// ---- prose, multi-line, more vendors, the cut, seeded idempotence ----------
const HEX40 = 'a1b2c3d4e5f60718'.repeat(3).slice(0, 40);
const HEX64 = 'a1b2c3d4e5f60718'.repeat(4);
const S = 'S3cretPw9';

const MUST_GO_3 = [
  // 1 code-shaped values under a secret key are secrets unless unmistakably code
  ['password = foo(bar)', 'foo(bar)'], ['password=abc(1)', 'abc(1)'], ['password=Summer(2024)', 'Summer(2024)'], ['pwd=dog(1)', 'dog(1)'],
  ['token=abc123xyz()', 'abc123xyz()'], ['password=Winter.is[1]', 'Winter'], ['password=a[1]', 'a[1]'], ['password: {abc}', '{abc}'],
  ['pass={Xy7!}', 'Xy7!'], ['secret: P@ss(word)1', 'P@ss(word)1'], ['const password = "' + S + '"', S], ['const token = Hunter(2)', 'Hunter(2)'],
  // 2 long flags by segment
  ['--db-password=' + S, S], ['--pwd ' + S, S], ['--client_secret=' + S, S], ['--auth ' + S, S], ['--api-key ' + S, S], ['--private-key ' + S, S],
  ['--access-key ' + S, S], ['--secret-key=' + S, S], ['--db_passwd ' + S, S], ['--credential ' + S, S], ['--db-token=' + S, S],
  // 3 hex next to a secret word
  ['here is the token ' + HEX40, HEX40.slice(0, 16)], ['please use ' + HEX40 + ' for auth', HEX40.slice(0, 16)],
  ['the key ' + HEX64, HEX64.slice(0, 16)], [HEX40 + ' is the password', HEX40.slice(0, 16)],
  // 4 dotted key then colon-digit
  ['config.secret:1234abcd', '1234abcd'], ['db.password:123456', '123456'], ['auth.token:9z8y7x', '9z8y7x'], ['token.env:9abc', '9abc'], ['password.txt:1234secret', '1234secret'],
  // 6 prose: a secret-looking single token
  ['password is correct-horse-battery', 'correct-horse'], ['password is ' + 'Zq9xTr4m' + '.', 'Zq9xTr4m'],
  ['password is correct,horse9', 'horse9'], ['password is set;x1', 'x1'], ['password is hunter2x and I logged in', 'hunter2x'], ['the password is correcthorsebatterystaple', 'correcthorse'],
  // 7 multi-line
  ['Authorization: Bearer\n' + S, S], ['Bearer\n' + S, S], ['--password\n' + S, S], ['mysql -u root -p\n' + S, S], ['curl -u\nuser:' + S, S],
  ['password:\n  ' + S, S], ['password: |\n  ' + S + '\n', S], ['password: >-\n  ' + S, S],
  // 8 more forms
  ['machine h login u password ' + S, S], ['password is: ' + S, S], ['password -> ' + S, S], ['password (' + S + ')', S],
  ['login with pw ' + S, S], ['I used token ' + S + ' and it failed', S], ['the api key ' + S, S],
  ['-e "DB_SECRET=Zq9 xTr4m"', 'xTr4m'], ['password = "Zq9 xTr4m"', 'xTr4m'], ["docker run -e 'DB_SECRET=Zq9 xTr4m' img", 'xTr4m'],
  // 9 vendors and encodings
  ['ya29.' + 'a0AfH6SMBx'.repeat(3), 'a0AfH6SMBx'], ['SG.' + 'AbCdEfGhIjKlMnOp' + '.' + 'AbCdEfGhIjKlMnOpQr', 'AbCdEfGhIj'],
  ['bot' + '123456789' + ':AA' + 'EhBP0av28FzRoIvbUGbc1ZrTqTqXyz012', 'EhBP0av28'], ['SK' + HEX40.slice(0, 32), HEX40.slice(0, 16)],
  ['MTIzNDU2Nzg5MDEyMzQ1Njc4' + '.GAbCdE.' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0', 'AbCdEfGhIjKlMn'],
  ['&quot;password&quot;: &quot;' + S + '&quot;', S], ['password%3D' + S, S], ['a=1&password%3d' + S + '%26b=2', S],
  ['MYSQL -p' + S, S], ['mysqladmin -u root -p' + S + ' status', S], ['PSQL -p ' + S, S], ['pg_dump -W -p ' + S, S],
  // round three: identity not shape, no declaration exemption, narrow stem exemption
  ['db-password:correct-horse', 'correct-horse'], ['db-password:letmein', 'letmein'], ['auth-token:abc-def-ghi', 'abc-def-ghi'], ['api-key:sunshine', 'sunshine'],
  ['client-secret:abc-def', 'abc-def'], ['admin-password:summer', 'summer'], ['db-token:abcdef', 'abcdef'],
  ['const password = getenv(PROD)', 'getenv(PROD)'], ['let token = Secret(Abc)', 'Secret(Abc)'], ['var secret = Hunter(Two)', 'Hunter(Two)'],
  ['const password = Summer(Time)', 'Summer(Time)'], ['const password = Tr0ub(dor)', 'Tr0ub(dor)'], ['const secret = Sunshine[Dog]', 'Sunshine[Dog]'],
  ['let password = Summer_Time()', 'Summer_Time()'], ['const password = Hunter.Two(x)', 'Hunter.Two(x)'], ['const apiKey = Zq9xTr4mAbCd()', 'Zq9xTr4mAbCd()'],
  ['password = passwords[Hunter]', 'Hunter'], ['password = password(Hunter)', 'Hunter'], ['token = token(Zq)', 'Zq'], ['secret = secrets[Zq]', 'Zq'], ['password: password(Summer)', 'Summer'],
  ['password=<' + Z + '>', Z], ['curl --user \\\n' + 'bob:' + Z, Z], ['Set-Cookie: sid=abc123def456; HttpOnly; Secure', 'abc123def456'], ['Set-Cookie: sid=' + Z + '; Path=/; SameSite=Lax', Z],
  ['Cookie: a=' + Z + '; b=' + V, V],
  // round four: no member-path shape exemption, whole-value placeholders, real header names only, narrow index, dash forms, typed assignment
  ['config.password = hunter.two', 'hunter.two'], ['db.password = Zq9x.Tr4m', 'Zq9x.Tr4m'], ['this.secret = abc.def123', 'abc.def123'],
  ['config.password = Hunter.Two9', 'Hunter.Two9'], ['user.password = pass.word', 'pass.word'], ['db.pass = sunshine.2024', 'sunshine.2024'],
  ['token=$TOKENabc', 'TOKENabc'], ['token=${tok}x', 'tok}x'], ['password: <token>x9', 'x9'],
  ['Access-Control-Token: ' + Z, Z], ['Access-Control-Allow-Secret: ' + Z, Z], ['Access-Control-Allow-Credentials: ' + V, V],
  ['password = passwords[abc]', 'abc'], ['password = passwords[sun]', 'sun'], ['password = password(abc)', 'abc'], ['password = passwords[dog]', 'dog'],
  ['password - ' + Z, Z], ['Password \u2014 ' + Z, Z], ['Password \u2013 ' + Z, Z], ['the password - ' + Z + '.', Z],
  ['password: string = ' + V, V], ['secret: str = ' + V, V], ['password: string = "' + V + '"', V],
];

const MUST_STAY_3 = [
  // 1 unmistakable code
  'key={item.id}', 'const token = tokens[i]', 'let session = getSession()', 'var token = tokens[idx];', 'token = tokens[i]', 'session = getSession()',
  'tokenBucket.take()', 'session.get()', 'getUser(token)', 'tokens[idx]',
  // 2 key alone is not a flag secret
  '--key-file path', '--keyring name', '--token flag', '--password-prompt', '--keep-going',
  // 3 bare ids
  HEX40, HEX64, 'commit ' + HEX40 + ' merged', 'the sha ' + HEX40 + ' was reverted', 'one two three four five ' + HEX40 + ' six',
  // 4 file:line
  'src/auth.js:12', 'src/auth.js:12: bad', 'password.txt:12 is long', 'token.env:9', 'config.json:100:5 broke',
  // 6 prose
  'API key is exposed in client bundle', 'JWT secret is hardcoded', 'this secret is baked into the image', 'credential is written to the log',
  'key: sort order wrong', 'auth: false positive', 'password is hidden!!', 'password is hidden', 'password is required.', 'token is invalid?',
  'password is not stored', 'secret is initialization and then more', 'token usage 1200/5000', 'The session: expired message looks wrong',
  // 8 quiet neighbours of the new forms
  'password (see docs)'.replace('(see docs)', 'is shown'), 'pw is required', 'token expired', 'token usage', 'token based auth', 'api key rotation', 'machine learning login page',
  'password reset flow', 'password - required', 'mysql --help', 'psql -p 5432', 'PSQL -p 5432',
  // 9
  'ya29. is the prefix', 'SG. is the prefix', 'SKU 12345', '&quot;hello&quot;', 'a%3Db',
  // 5
  'ci-security:tag-pin:src/a.js:12', 'cookie-sec:src/app.js:40', 'secrets:commented-fallback:x.js', 'SESSION_COOKIE_SECURE = False', 'Access-Control-Allow-Credentials: true',
  // round three: real finding messages come back whole
  // round four
  'token=$TOKEN', 'token=${TOKEN}', 'password = config.password', 'password = process.env.DB_PASSWORD', 'secret = req.body.secret', 'token = request.token',
  'key = options.key', 'password = this.password;', 'secret: settings.SECRET', 'Access-Control-Allow-Credentials: true', 'Access-Control-Allow-Credentials: false',
  'Access-Control-Allow-Origin: *', 'Access-Control-Allow-Headers: Content-Type', 'Access-Control-Max-Age: 600', 'Access-Control-Expose-Headers: X-Id',
  'password = passwords[i]', 'password = passwords[id]', 'token = tokens[name]', 'secret = secrets[key]', 'password = getPassword()',
  'secret \u2014 see the docs', 'pin \u2014 supply-chain risk', 'password - see below',
  'password: string', 'secret: str', 'password: string = $PASSWORD',
  '`Access-Control-Allow-Origin: *` co-occurs with `Access-Control-Allow-Credentials: true` \u2014 cross-site credentialed reads are possible',
  '"lodash": "*" is a wildcard/latest pin \u2014 supply-chain risk', 'the pin \u2014 supply-chain risk',
  "Unexpected token '%' in JSON at position 0", 'Unexpected token < in JSON', 'unexpected token }',
  'Cookie "sessionid" has no HttpOnly flag on the live response \u2014 readable from JS', 'Session cookie missing HttpOnly flag on cookie "sid" in login',
  'Expected: scan that host with a token (--crawl-header "Authorization: ...").', 'Add the HttpOnly flag: Set-Cookie: sid=...; HttpOnly; Secure; SameSite=Lax',
  'Set-Cookie: sid=[redacted]; HttpOnly; Secure; SameSite=Lax', 'fetch(url, { credentials: include })', 'credentials: same-origin', 'Authorization: ...', 'token: <token>', 'password: ***', 'password: REDACTED',
  'Pass `timeout: false` beside the call', 'Use `valueFrom: { secretKeyRef: { name: ..., key: ... } }` so the value lives in a Secret', 'Authorization: Bearer $TOKEN', 'Give the crawler a session: --crawl-header "Authorization: Bearer $TOKEN", --crawl-cookie "session=..."',
  'password: <Zq9xTr4m>'.replace('<Zq9xTr4m>', '<token>'),
  'password: xxx', 'secret: \u2026', "{ 'set-cookie': string | string[] }", 'secret_key: str', 'cookie "x" is set',
  'Why is the cookie-sec flagged?', 'cookie banner removed', 'a cookie: is set',
];

describe('feedback redaction (third review): shapes that must go', () => {
  for (const [input, secret] of MUST_GO_3) it(`redacts: ${JSON.stringify(input).slice(0, 56)}`, () => gone(input, secret));
});
describe('feedback redaction (third review): the quiet side, byte for byte', () => {
  for (const text of MUST_STAY_3) it(`keeps: ${JSON.stringify(text).slice(0, 56)}`, () => assert.strictEqual(r(text), text));
});

describe('feedback redaction: every module:rule id the modules declare passes through', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const ids = new Set();
  (function walk(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) { walk(p); continue; }
      if (!p.endsWith('.js')) continue;
      const mod = path.basename(p, '.js');
      const src = fs.readFileSync(p, 'utf8');
      for (const m of src.matchAll(/(?:rule|ruleId|id)\s*:\s*['"]([a-z][a-z0-9-]+)['"]/g)) ids.add(`${mod}:${m[1]}`);
      for (const m of src.matchAll(/['"]([a-z][a-z0-9-]*:[a-z][a-z0-9-]+)['"]/g)) ids.add(m[1]);
    }
  })(path.join(__dirname, '..', 'src', 'modules'));
  it('enumerates a real set of ids', () => assert.ok(ids.size > 300, `only ${ids.size} ids`));
  it('every id is byte for byte, alone and in a sentence', () => {
    const bad = [];
    for (const id of ids) {
      const sentence = `The ${id} finding is wrong, it is set in settings.py`;
      if (r(id) !== id || r(sentence) !== sentence) bad.push(`${id} -> ${r(sentence)}`);
    }
    assert.deepStrictEqual(bad, []);
  });
  it('control: a keyed secret that looks like the first half of an id still goes', () => {
    gone('secret: ' + S, S);
    gone('cookie: a=' + S + '; b=2', S);
  });
});

describe('feedback redaction: the cut at 4000 characters leaves no recognisable prefix', () => {
  const TOK = 'gh' + 'p_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const pad = (n) => 'x '.repeat(Math.ceil(n / 2)).slice(0, n);
  const windows8 = (t) => Array.from({ length: t.length - 7 }, (_, i) => t.slice(i, i + 8));
  for (const at of [3960, 3975, 3990, 3996, 3999]) {
    it(`token straddling ${at}`, () => {
      const out = r(pad(at) + TOK);
      for (const w of windows8(TOK)) assert.ok(!out.includes(w), `window ${w} at ${at}`);
    });
  }
  it('a long unbroken run is dropped back to 3800', () => {
    const out = r('word ' + 'a'.repeat(4500));
    assert.ok(out === null || out.length <= 3800);
  });
  it('short text is unaffected', () => assert.strictEqual(r('hello world'), 'hello world'));
});

describe('feedback redaction: 5,000 seeded random inputs are idempotent', () => {
  let seed = 20261111;
  const rnd = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const frags = [...MUST_GO.map((c) => c[0]), ...MUST_GO_3.map((c) => c[0]), ...MUST_STAY, ...MUST_STAY_3, '[redacted]', 'password', 'Bearer', '--password', '-p', 'mysql', 'is', '=', ':', '\n', '  '];
  it('redact(redact(x)) === redact(x)', () => {
    const bad = [];
    for (let i = 0; i < 5000; i++) {
      const n = 1 + Math.floor(rnd() * 6);
      let x = '';
      for (let j = 0; j < n; j++) x += frags[Math.floor(rnd() * frags.length)] + (rnd() < 0.5 ? ' ' : '\n');
      const once = r(x);
      if (once !== null && r(once) !== once) bad.push(JSON.stringify(x).slice(0, 120));
    }
    assert.deepStrictEqual(bad.slice(0, 5), []);
  });
  it('every fixture is idempotent', () => {
    for (const x of [...MUST_GO_3.map((c) => c[0]), ...MUST_STAY_3]) { const once = r(x); if (once !== null) assert.strictEqual(r(once), once, x); }
  });
});

describe('feedback redaction: per-call time on 4000-character worst cases', () => {
  const CASES = { 'a-': 'a-'.repeat(2000), 'a/': 'a/'.repeat(2000), 'a.': 'a.'.repeat(2000), brace: 'password={' + 'a'.repeat(3980) + '}', digits: '1 '.repeat(2000), pairs: 'password=a '.repeat(360) };
  for (const [name, text] of Object.entries(CASES)) {
    it(`${name} averages under 5 ms over 1,000 calls`, () => {
      r(text);
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < 1000; i++) r(text);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 1000;
      console.log(`# per call ${name}: ${ms.toFixed(2)} ms`);
      assert.ok(ms < 5, `${name} ${ms}ms per call`);
    });
  }
});

// The merge with main brought ciSecurity's and terraform's OIDC messages into the corpus: three came
// back altered. Two GitHub OIDC names are quiet with their exact values only; every neighbour that
// carries a real value still goes (Doctrine 3), including the shapes the review of 94100a62 found leaking.
describe('feedback redaction: GitHub OIDC names stay readable, nothing else loosens', () => {
  // FIRES list below also carries the shapes the review of b7d91c90 found (F3).
  it('QUIET: `id-token: write` in prose, with the sentence after the span intact', () => {
    const t = 'value grants `id-token: write` in a pwn-request-shaped workflow (`pull_request_target` + PR head checkout)';
    assert.strictEqual(r(t), t);
    assert.strictEqual(r('permissions:\n  id-token: read'), 'permissions: id-token: read', 'whitespace folds, the value stays');
  });
  it('FIRES: an id-token key with any other value, inside or outside a code span', () => {
    assert.strictEqual(r('`id-token: eyJhbGciOiJIUzI1NiJ9x`'), '`id-token: [redacted]`');
    assert.strictEqual(r('id-token: Zq9xTr4mPw'), 'id-token: [redacted]');
    assert.strictEqual(r('id-token: writeZq9xTr4m'), 'id-token: [redacted]');
  });
  it('QUIET: a named claim on the Actions OIDC issuer; FIRES: any other value on it', () => {
    const t = 'Pin `token.actions.githubusercontent.com:sub` under `StringEquals` to `repo:<owner>/<repo>:ref:refs/heads/<branch>`.';
    assert.strictEqual(r(t), t);
    assert.ok(!r('token.actions.githubusercontent.com:Zq9xTr4mPw').includes('Zq9xTr4mPw'));
  });
  it('FIRES: the shapes that leaked at 94100a62 (code span closing at the separator, host-name keys)', () => {
    for (const [text, secret] of [
      ['DB_PASSWORD=` Zq9xTr4mPw', 'Zq9xTr4mPw'],
      ['set `api_token: hunter2xyz` then retry', 'hunter2xyz'],
      ["password.example.com: 'hunter'", 'hunter'],
      ['auth.example.com: dragon', 'dragon'],
      // Review of b7d91c90 (F3): text joined on after the allowed word's backtick is part of the value.
      ['id-token: write`Zq9xTr4mPw', 'Zq9xTr4mPw'],
      ['token.actions.githubusercontent.com:sub`hunter', 'hunter'],
      ['`id-token: none`aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3`', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3'],
    ]) assert.ok(!r(text).includes(secret), `${text} -> ${r(text)}`);
  });
});

// Review of bdec7452 (F4): a value read across a Markdown code span swallowed the next key's
// head, and the cursor jump skipped it, so the second secret came back unkeyed and whole.
describe('feedback redaction: a value never swallows the next secret key', () => {
  for (const [text, secrets] of [
    ['`password: hunter2x` and `token: Zq9xTr4mPw`', ['hunter2x', 'Zq9xTr4mPw']],
    ['`password: hunter2x` then `api_key: Zq9xTr4mPw` and `secret: Kp7vWq2zLm`', ['hunter2x', 'Zq9xTr4mPw', 'Kp7vWq2zLm']],
    ['password: "hunter2x" and token: Zq9xTr4mPw', ['hunter2x', 'Zq9xTr4mPw']],
    ["`db_password: hunter2x` or 'token: Zq9xTr4mPw'", ['hunter2x', 'Zq9xTr4mPw']],
  ]) {
    it(`FIRES: every secret in ${text}`, () => {
      const out = r(text);
      for (const v of secrets) assert.ok(!out.includes(v), `${v} survived: ${out}`);
    });
  }
  it('CONTROL: a key after a value that is not secret keeps its own name and loses only its value', () => {
    assert.strictEqual(r('`mode: fast` and `token: Zq9xTr4mPw`'), '`mode: fast` and `token: [redacted]`');
  });
});

describe('feedback redaction: the finding messages our modules emit (precision control)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const messages = new Set();
  const FIELD_RE = /\b(?:message|title|description|suggestion)\s*:\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
  (function walk(dir) {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, f.name);
      if (f.isDirectory()) { walk(p); continue; }
      if (!p.endsWith('.js')) continue;
      for (const m of fs.readFileSync(p, 'utf8').matchAll(FIELD_RE)) {
        const text = m[2].replace(/\$\{[^}]*\}/g, 'value').replace(/\\(["'`\\])/g, '$1');
        if (text.length >= 12 && /\s/.test(text)) messages.add(text);
      }
    }
  })(path.join(__dirname, '..', 'src', 'modules'));
  // Pinned at the measured count (0); it only goes down. A message that is plain prose and
  // comes back altered is a defect to fix, never a number to raise.
  const PINNED_ALTERED = 0;
  it('collects a real corpus', () => { console.log(`# corpus messages: ${messages.size}`); assert.ok(messages.size > 500, `only ${messages.size} messages`); });
  it(`alters at most ${PINNED_ALTERED} of them`, () => {
    const altered = [];
    for (const text of messages) {
      const out = r(text);
      if (out !== text.replace(/\s+/g, ' ').trim().slice(0, 1000)) altered.push(`${text}\n    => ${out}`);
    }
    assert.ok(altered.length <= PINNED_ALTERED, `${altered.length} altered, pinned ${PINNED_ALTERED}:\n${altered.join('\n')}`);
  });
});

// Review of 2026-11-16 (head 5850e534): a vendor pattern replaced only the head of a value that
// began with a vendor prefix, and every later pass skipped a value that started with the marker,
// so the rest of the secret was stored and posted. Main redacts each keyed row in full.
describe('feedback redaction: a vendor-prefixed secret is consumed whole, never in part', () => {
  const TAILS = [
    ['password=' + 'sk_live_' + 'abcdefgh!Rest0fP4ss', 'Rest0fP4ss', 'password=[redacted]'],
    ['token=' + 'ghp_' + 'aaaaaaaaaaaaaaaaaaaaaaaa.moreSecret9', 'moreSecret9', 'token=[redacted]'],
    ['secret=' + 'whsec_' + 'MfKQ9r8GKYqrTwj+PD8ILPZIo2LaLaSw', 'PD8ILPZIo2LaLaSw', 'secret=[redacted]'],
    ['secret=' + 'SG.' + 'aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb+tail42', 'tail42', 'secret=[redacted]'],
    ['password=' + 'xoxb-' + 'abc123defgh_tail_9x', 'tail_9x', 'password=[redacted]'],
    ['--password=' + 'sk_live_' + 'abcdefgh!Rest0fP4ss', 'Rest0fP4ss', '--password=[redacted]'],
    ['password is ' + 'sk_live_' + 'abcdefgh!Rest0fP4ss', 'Rest0fP4ss', 'password is [redacted]'],
  ];
  for (const [input, tail, want] of TAILS) {
    it(`keyed: ${want.split('=')[0]} loses the tail ${tail}`, () => {
      assert.strictEqual(r(input), want);
    });
  }
  const BARE = [
    ['sk_live_' + 'abcdefgh!Rest0fP4ss', 'Rest0fP4ss'],
    ['ghp_' + 'aaaaaaaaaaaaaaaaaaaaaaaa.moreSecret9', 'moreSecret9'],
    ['SG.' + 'aaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbb+tail42', 'tail42'],
    ['xoxb-' + 'abc123defgh_tail_9x', 'tail_9x'],
    ['whsec_' + 'abc123+def/ghiJKL==', 'ghiJKL'],
  ];
  for (const [token, tail] of BARE) {
    it(`bare in a sentence: ${token.slice(0, 6)} loses the tail ${tail}`, () => {
      assert.strictEqual(r(`see ${token} now`), 'see [redacted] now');
    });
  }
  it('sentence punctuation and brackets after a token stay', () => {
    assert.strictEqual(r('use ' + 'sk_live_' + 'abcdefgh1234.'), 'use [redacted].');
    assert.strictEqual(r('key (' + 'sk_live_' + 'abcdefgh1234), ok'), 'key ([redacted]), ok');
    assert.strictEqual(r('"' + 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2", she said'), '"[redacted]", she said');
  });
  it('a value that is only the marker is left as it is (stable on a second pass)', () => {
    for (const [input] of TAILS) assert.strictEqual(r(r(input)), r(input));
  });
});
