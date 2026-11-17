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
const { redactFeedbackText: r } = require('../website/app/lib/feedback-redact');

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
