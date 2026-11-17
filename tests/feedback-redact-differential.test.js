/**
 * feedback-redact: differential fuzz against the redactor main shipped before #8496.
 *
 * Every reviewed head of #8496 was green on its own tests and still leaked a shape main
 * redacted; a seeded fuzz against main found each one in seconds. This keeps that fuzz as a
 * gate: for a seeded set of keyed inputs (dashes, quotes, rule-id prefixes, Bearer, code
 * paths, backticks, several keys in one line), no synthetic secret that main's passes remove
 * may survive the current redactor. Main's passes are restated verbatim below (main 466c9255,
 * website/app/lib/feedback-redact.js); only the ones that can touch a random alphanumeric
 * secret are kept, since the vendor shapes need their own prefixes and never match one.
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { redactFeedbackText: r, keepMainRedactions } = require('../website/app/lib/feedback-redact');

// main 466c9255, verbatim.
const MAIN_BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi;
const MAIN_URL_USERINFO_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const MAIN_IDENTIFIER_KEYED_RE =
  /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization)\b\s*[:=]\s*["']?[^\s"',;]{6,}/gi;
const MAIN_LONG_OPAQUE_RE = /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}\b/g;
function mainRedact(text) {
  return text.replace(MAIN_BEARER_RE, '[redacted]').replace(MAIN_URL_USERINFO_RE, '$1[redacted]@')
    .replace(MAIN_IDENTIFIER_KEYED_RE, '$1=[redacted]').replace(MAIN_LONG_OPAQUE_RE, '[redacted]').replace(/\s+/g, ' ').trim();
}

// mulberry32: the same seed gives the same inputs on every machine.
function generator(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KEYS = ['password', 'passwd', 'pwd', 'secret', 'token', 'api_key', 'api-key', 'apikey', 'access_key', 'access-key', 'private_key',
  'authorization', 'Authorization', 'Password', 'TOKEN', 'SECRET', 'DB_PASSWORD', 'id-token', 'x.token', 'db.password', 'secrets', 'auth-bypass',
  'token.actions.githubusercontent.com', 'mode', 'name', 'auth', 'session'];
const SEPS = [':', ': ', '=', ' = ', ' : ', '=>', '=> ', ':\t', '==', ' :', '= ', ':"', '="', ": '", '=`', ': `', '%3D', '%3A'];
const PRE = ['', '`', '"', "'", '(', 'x ', 'see ', 'set ', 'secrets:', 'auth-bypass:', '\n', '- ', '{"', '-', '--', './app -', 'vault login -',
  'echo "', 'id-token: write` ', '`id-token: write` ', 'token.actions.githubusercontent.com:sub` ', 'Bearer ', 'Authorization: Bearer '];
const VALPRE = ['', '', '', 'this.', 'self.', 'config.', 'env.', 'opts.', 'settings.', 'request.', 'process.env.', 'this.is.', 'write', 'read`',
  'write`', 'sub`', 'none` ', 'write` and ', '`', '"', "'", '"`', 'Bearer ', 'Basic ', 'string = ', 'x ', 'is ', '[redacted]', 'required ',
  'tokens[', 'getToken(', '${', '...'];
const VALPOST = ['', '', '`', '"', "'", '.', ',', ';', ')', '` ', '`.', '`x', ']', '()', ' and more', '\n', '}', '"}', ' password: ', '`,', ' -v'];
const JOIN = [' ', ' and ', '\n', '; ', ', ', '` and `', '`\n`', ' `', '` ', '', '" and "', ' then ', '`) (`'];
const ALPHABET = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// Low-entropy passwords (review of aaf1c038): a name-shaped value is not evidence of code.
const WORDS = ['hunterhunter', 'correcthorse', 'letmeinplease', 'sunshinedragon', 'monkeymonkey', 'qwertyuiopas', 'rainbowunicorn',
  'opensesame', 'administrator', 'trustnobody', 'batterystaple', 'dragonslayer'];
const ROOTS = ['this.', 'config.', 'env.', 'self.', 'opts.', 'settings.', 'request.', 'process.env.', 'req.body.', 'config.a.b.'];
// A word-shaped secret: [the value text, the word that must not survive].
function wordValue(rnd, pick) {
  const w = pick(WORDS);
  const w2 = pick(WORDS);
  const stem = pick(['Password', 'Token', 'Secret']);
  switch (Math.floor(rnd() * 8)) {
    case 0: return [w, w];
    case 1: return [pick(ROOTS) + w, w];
    case 2: return [pick(ROOTS) + w.toUpperCase() + '_' + w2.toUpperCase(), w.toUpperCase()];
    case 3: return [pick(ROOTS) + w + '_' + w2, w];
    case 4: return ['get' + stem + w + '()', w];
    case 5: return [stem.toLowerCase() + w + pick(['()', '[i]']), w];
    case 6: return [w + ' ' + w2 + ' ' + pick(WORDS), w];
    default: return ['${' + w + '}', w];
  }
}

function makeInput(rnd) {
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const secrets = [];
  const piece = () => {
    if (rnd() < 0.3) {
      const [value, word] = wordValue(rnd, pick);
      secrets.push(word);
      return pick(PRE) + pick(KEYS) + pick(SEPS) + value + pick(VALPOST);
    }
    let s = 'Q';
    for (let i = 7 + Math.floor(rnd() * 8); i > 0; i--) s += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
    s += '7';
    secrets.push(s);
    return pick(PRE) + pick(KEYS) + pick(SEPS) + pick(VALPRE) + s + pick(VALPOST);
  };
  let text = piece();
  for (let k = Math.floor(rnd() * 3); k > 0; k--) text += pick(JOIN) + piece();
  return { text, secrets };
}

const SEED = 20261117;
const INPUTS = 50000;
const BUDGET_MS = 30000;
const REVIEW_INPUTS = 30000;

describe('feedback redaction: nothing main redacts survives (seeded differential fuzz)', () => {
  it('the generator is deterministic', () => {
    const a = generator(SEED);
    const b = generator(SEED);
    for (let i = 0; i < 50; i++) assert.deepStrictEqual(makeInput(a), makeInput(b));
  });
  it('the baseline is main: it redacts the five shapes the review of cfcf708a named', () => {
    for (const t of ['./app -password=Zq9xTr4mPw', 'echo "token="Zq9xTr4mPw', 'token: env.Zq9xTr4mPw', 'secrets:token=Zq9xTr4mPw', 'Bearer token="Zq9xTr4mPw"']) {
      assert.ok(!mainRedact(t).includes('Zq9xTr4mPw'), t);
    }
  });
  it(`${INPUTS} seeded inputs: 0 secrets kept that main removes, within ${BUDGET_MS / 1000} s`, () => {
    const rnd = generator(SEED);
    const leaks = [];
    let checked = 0;
    let leaked = 0;
    const t0 = Date.now();
    for (let i = 0; i < INPUTS; i++) {
      const { text, secrets } = makeInput(rnd);
      const main = mainRedact(text);
      const head = r(text) || '';
      for (const s of secrets) {
        if (main.includes(s)) continue;
        checked++;
        if (!head.includes(s)) continue;
        leaked++;
        if (leaks.length < 10) leaks.push(`${JSON.stringify(text)}\n    head: ${JSON.stringify(head)}\n    main: ${JSON.stringify(main)}`);
      }
    }
    const ms = Date.now() - t0;
    console.log(`# differential: ${INPUTS} inputs, ${checked} secrets main removes, ${leaked} kept here, ${ms} ms`);
    assert.ok(checked > INPUTS / 2, `only ${checked} secrets were redacted by main: the generator lost its keyed shapes`);
    assert.deepStrictEqual(leaks, []);
    assert.ok(ms < BUDGET_MS, `${ms} ms`);
  });
});

// The review of ac4784dc's generator, restated: the value forms each exemption grammar let through
// (UPPER_SNAKE suffixes, members after calls and indexes, rule-id prefixes, placeholders, URLs).
// The safety net is what holds these at 0; the grammar alone kept 1,954 shapes.
const REVIEW_WORDS = ['hunterhunter', 'letmein', 'sunshine', 'dragonfly', 'trustno', 'monkeymonkey', 'qwertyuiop', 'opensesame', 'batterystaple', 'rainbowunicorn'];
const KNOWN = ['name', 'user', 'username', 'password', 'token', 'secret', 'id', 'host', 'url', 'value', 'api', 'key', 'access', 'default'];
const REVIEW_KEYS = ['password', 'passwd', 'pwd', 'secret', 'token', 'api_key', 'api-key', 'apikey', 'access_key', 'access-key', 'private_key', 'authorization',
  'Password', 'TOKEN', 'SECRET', 'API_KEY'];
const REVIEW_SEPS = ['=', ' = ', ': ', ':', '=>', '==', ' : ', '= ', ':\t', '%3D'];
const REVIEW_PRE = ['', 'x ', 'see ', 'export ', '`', '"', "'", '{"', '- ', 'secrets:', 'auth-bypass:', 'cookie-security:', 'Bearer ', '-', '--', '\n', ' and ', 'set '];
function reviewInput(rnd) {
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const rs = (n) => Array.from({ length: n }, () => pick(ALPHABET)).join('');
  const secretTok = () => {
    const k = rnd();
    if (k < 0.3) return 'Q' + rs(7 + Math.floor(rnd() * 8));
    if (k < 0.5) return pick(REVIEW_WORDS);
    if (k < 0.65) return pick(REVIEW_WORDS) + '777';
    if (k < 0.8) return 'Q' + rs(9).toUpperCase().replace(/[^A-Z0-9]/g, 'Q');
    return pick(REVIEW_WORDS).toUpperCase();
  };
  const value = () => {
    const s = secretTok();
    const kn = pick(KNOWN);
    const KN = kn.toUpperCase();
    const forms = [
      () => s,
      () => pick(['this.', 'config.', 'env.', 'self.', 'opts.', 'process.env.', 'settings.', 'request.', 'req.body.', 'os.environ.'])
        + pick([s, kn + s, s + '_' + KN, s.toUpperCase() + '_KEY', s.toUpperCase() + '_PASSWORD', s.toUpperCase() + '_TOKEN', s.toUpperCase() + '_URL',
          kn + '.' + s, s + '.' + kn, kn + '_' + s, KN + '_' + s.toUpperCase(), 'get' + s]),
      () => '$' + s.toUpperCase() + pick(['_KEY', '_PASS', '_TOKEN', '_SECRET', '_ID', '_NAME', '']),
      () => '${' + s.toUpperCase() + pick(['_KEY', '_PASS', '_TOKEN', '_SECRET', '_ID', '']) + '}',
      () => pick(['get', 'read', 'load', 'fetch', '', 'use']) + pick(['Password', 'Token', 'Secret', 'Key']) + pick([s, 'Value', 'Name', ''])
        + pick(['()', '(' + s + ')', '[' + s + ']', '[i]', '.' + s, '()[' + s + ']', '().' + s]),
      () => pick(['tokens', 'passwords', 'secrets', 'keys']) + pick(['[' + s + ']', '[i]', '.' + s, '[i].' + s, '(i)' + s]),
      () => s + pick(['.js', '.ts', '.py', '.md', ':12', '.js:12']),
      () => pick(['string = ', 'str = ', 'number = ', 'any = ', ' ', 'is ', '"', "'", '`', 'Bearer ', 'Basic ', 'Token ']) + s,
      () => '"' + s + '"',
      () => pick(['true', 'false', 'none', 'null', 'write', 'read', 'sub', 'required', 'hidden']) + pick(['`' + s, ' ' + s, '.' + s, '`.' + s, '_' + s, '-' + s, ':' + s]),
      () => '{' + s + '}',
      () => '<' + s + '>',
      () => pick(['https://u:', 'redis://:', 'postgres://admin:']) + s + '@' + pick(['db', 'localhost:5432', 'host.com', '10.0.0.1']) + '/x',
    ];
    return [pick(forms)() + pick(['', '', '.', ',', ';', ')', '`', '"', '\n', ' ok', ' and more', '}']), s];
  };
  let text = '';
  const secrets = [];
  for (let i = 1 + Math.floor(rnd() * 3); i > 0; i--) {
    const [v, core] = value();
    secrets.push(core);
    const key = rnd() < 0.2 ? pick(['config.', 'this.', 'x.', 'db.', 'DB_', 'MY_', 'app-', 'auth.']) + pick(REVIEW_KEYS) : pick(REVIEW_KEYS);
    text += pick(REVIEW_PRE) + key + pick(REVIEW_SEPS) + v + pick([' ', '\n', '; ', ', ', ' and ', '` and `', '']);
  }
  if (rnd() < 0.1) text = pick(['https://', 'foo-', 'see.']) + text;
  return { text, secrets };
}
// The review's hand-written shapes (its p1 list) that main redacts.
const REVIEW_SHAPES = [
  ['password = process.env.ZQ9XKP2MT7VW_KEY', 'ZQ9XKP2MT7VW'], ['password=$ZQ9XKP2MT7VW_PASS', 'ZQ9XKP2MT7VW'], ['password = config.nameZq9xKp2m', 'Zq9xKp2m'],
  ['password = this.user_hunter2', 'hunter2'], ['token = tokens[secretword]', 'secretword'], ['token = getToken(Zq9xKp)', 'Zq9xKp'],
  ['see.https://user:hunter2pass@host.com/x', 'hunter2pass'], ['password = this.HUNTER_PASSWORD', 'HUNTER'], ['password = env.CORRECT_HORSE_BATTERY_KEY', 'CORRECT'],
  ['password = this.passwordhunter', 'passwordhunter'], ['password = this.Zq9xKp2mPassword', 'Zq9xKp2m'], ['token: this.hunterToken', 'hunterToken'],
  ['secrets:password:hunterhunter', 'hunterhunter'], ['secrets:hardcoded-password:Zq9xKp2m.js', 'Zq9xKp2m'],
  ['password = getPassword().hunterhunter', 'hunterhunter'], ['token = tokens[i].Zq9xKp2mT7', 'Zq9xKp2mT7'], ['secrets:API-KEY:sunshine', 'sunshine'],
  ['password=${BATTERYSTAPLE_SECRET}', 'BATTERYSTAPLE'],
];

describe('feedback redaction: the review generator of ac4784dc against main (the safety net)', () => {
  it('the baseline is main: it removes every hand-written shape', () => {
    for (const [t, secret] of REVIEW_SHAPES) assert.ok(!mainRedact(t).includes(secret), t);
  });
  it('the hand-written shapes: 0 kept', () => {
    assert.deepStrictEqual(REVIEW_SHAPES.filter(([t, secret]) => (r(t) || '').includes(secret)).map(([t]) => t), []);
  });
  it(`${REVIEW_INPUTS} seeded inputs: 0 secrets kept that main removes`, () => {
    const rnd = generator(SEED + 1);
    const leaks = [];
    let checked = 0;
    for (let i = 0; i < REVIEW_INPUTS; i++) {
      const { text, secrets } = reviewInput(rnd);
      const main = mainRedact(text);
      const head = r(text) || '';
      for (const s of secrets) {
        if (s.length < 5 || main.includes(s)) continue;
        checked++;
        if (head.includes(s) && leaks.length < 10) leaks.push(`${JSON.stringify(text)}\n    head: ${JSON.stringify(head)}\n    main: ${JSON.stringify(main)}`);
      }
    }
    console.log(`# review differential: ${REVIEW_INPUTS} inputs, ${checked} secrets main removes, ${leaks.length} kept here`);
    assert.ok(checked > REVIEW_INPUTS / 2, `only ${checked} secrets were redacted by main`);
    assert.deepStrictEqual(leaks, []);
  });
});

// The net on its own: given the original text as the output (as if every finer pass were gone),
// it still removes everything main removes, on both generators. This is what makes the guarantee
// hold by construction rather than by the finer passes being right.
describe('feedback redaction: the safety net alone holds main\'s line', () => {
  for (const [label, make, seed] of [['keyed generator', makeInput, SEED], ['review generator', reviewInput, SEED + 1]]) {
    it(`${label}: 20000 inputs, 0 kept`, () => {
      const rnd = generator(seed);
      const leaks = [];
      for (let i = 0; i < 20000; i++) {
        const { text, secrets } = make(rnd);
        const main = mainRedact(text);
        const net = keepMainRedactions(text, text);
        for (const s of secrets) if (s.length >= 5 && !main.includes(s) && net.includes(s) && leaks.length < 10) leaks.push(`${JSON.stringify(text)} => ${JSON.stringify(net)}`);
      }
      assert.deepStrictEqual(leaks, []);
    });
  }
  // One pin per main pass, so that dropping any of them fails by name.
  for (const [input, secret] of [
    ['password=Qx7-Ab9', 'Ab9'], ['token: hunterhunter', 'hunterhunter'], ['password = this.HUNTER_PASSWORD', 'HUNTER'], ['token = tokens[i].' + 'Zq9xKp2mT7', 'Zq9xKp2mT7'],
    ['see https://u:Zq9xKp2mT7@host.com/x', 'Zq9xKp2mT7'], ['postgres://admin:Zq9xKp2mT7@db/x', 'Zq9xKp2mT7'], ['Authorization: Bearer ' + 'Zq9xKp2mT7Zq9xKp2mT7', 'Zq9xKp2mT7'],
    ['key ' + 'sk' + '_live_Zq9xKp2mT7abc', 'Zq9xKp2mT7'], ['mail bob.hunter@example.com now', 'bob'], ['blob ' + 'Zq9xKp2mT7'.repeat(5), 'Zq9xKp2mT7'],
    ['secrets:hardcoded-password:Zq9xKp2m.js', 'Zq9xKp2m'], ['secrets:API-KEY:sunshinedragon', 'sunshinedragon'],
  ]) it(`removes: ${input}`, () => assert.ok(!keepMainRedactions(input, input).includes(secret), keepMainRedactions(input, input)));
  it('the readable forms pass through it untouched', () => {
    for (const t of ['password = this.name', 'password=process.env.DB_PASSWORD', 'token = this.authToken', 'password = getPassword()', 'token = tokens[i]',
      'value grants `id-token: write` here', 'secrets:hardcoded-password:src/a.js:12', 'commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b landed']) {
      assert.strictEqual(keepMainRedactions(t, t), t);
    }
  });
});
