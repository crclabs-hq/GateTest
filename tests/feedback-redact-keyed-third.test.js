/**
 * feedback-redact: the third review's shapes (code-shaped values, long flags, hex, rule ids, prose,
 * multi-line, more vendors, the cut, seeded idempotence) and the later precision controls. Split
 * from feedback-redact-keyed.test.js, which holds the first two reviews.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { redactFeedbackText: r } = require('../website/app/lib/feedback-redact');

const { V, Z, MUST_GO, MUST_STAY } = require('./helpers/feedback-redact-cases');

function gone(input, secret) {
  const out = r(input);
  assert.ok(!out.includes(secret), `leaked ${secret} in: ${out}`);
  assert.match(out, /\[redacted/, out);
  return out;
}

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
  // 3b a bare 40/64-hex run: main redacts it (as any 40+ letter-digit run), so it goes here too
  // (review of a668d44e: a git object id is not told apart from a 40-hex token by its shape)
  [HEX40, HEX40.slice(0, 16)], [HEX64, HEX64.slice(0, 16)], ['commit ' + HEX40 + ' merged', HEX40.slice(0, 16)],
  ['the sha ' + HEX40 + ' was reverted', HEX40.slice(0, 16)], ['one two three four five ' + HEX40 + ' six', HEX40.slice(0, 16)],
  ['commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b landed', '9f86d081884c'],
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
