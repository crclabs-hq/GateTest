'use strict';

// Sazvy (alecrae.com PR 9980, apps/api/src/lib/push/mobile-push.ts:241-242): an
// error-message map keyed `InvalidProviderToken` / `ExpiredProviderToken` whose
// values are English sentences was blocked as a "Token". The exemption is tied to
// the VALUE's own evidence (words separated by spaces, no run that is key
// material) and applies to the Token pattern only, never to passphrase slots.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { assertGrowsLinearly } = require('./helpers/growth-guard');
const SecretsModule = require('../src/modules/secrets');

async function fires(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-token-prose-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), source);
    const checks = [];
    await new SecretsModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.some((c) => !c.passed && c.name === 'secrets:src/a.js');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Synthetic bodies, never real credentials.
const RANDOM40 = ['k9Qz', 'Xp2L', 'mR7v', 'Tn4W', 'b8Yd', 'H3cF', 'j6Ns', 'U5aE', 'q1Gh', 'Zc0P'].join('');
const LIVE_BODY = 'Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9';
const LIVE_KEY = `sk_live_${LIVE_BODY}`; // gluecron:allow-secret synthetic test fixture, not a credential
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ4In0', 'c2lnbmF0dXJl'].join('.'); // gluecron:allow-secret synthetic test fixture, not a credential

describe('Token pattern: an English sentence value is not a secret', () => {
  it('QUIET: the two Sazvy lines', async () => {
    assert.equal(await fires([
      'const keyId = process.env.APNS_KEY_ID;',
      'const teamId = process.env.APNS_TEAM_ID;',
      'const REASONS = {',
      '  InvalidProviderToken: "APNS_KEY_ID / APNS_TEAM_ID do not match the .p8 key, or the key was revoked",',
      '  ExpiredProviderToken: "the provider token is too old; check the box clock",',
      '};', ''].join('\n')), false);
  });
  it('QUIET: the wrapped variant (value on the next line)', async () => {
    assert.equal(await fires('const R = {\n  BadEnvironmentKeyInToken:\n    "the key was sent to the wrong environment, use the other host",\n};\n'), false);
  });
  it('QUIET: three more error and i18n strings under Token or Key names', async () => {
    assert.equal(await fires('const E = { MissingAccessToken: "you need to sign in again before you can continue." };\n'), false);
    assert.equal(await fires('const t = { BadCsrfToken: "this form has expired, please reload the page and try again" };\n'), false);
    assert.equal(await fires('const m = { InvalidRefreshToken: "Your session is no longer valid. Sign in once more." };\n'), false);
  });
});

describe('Token pattern: real credentials still fire', () => {
  it('FIRES: ProviderToken holding a 40-character random value', async () => {
    assert.equal(RANDOM40.length, 40);
    assert.equal(await fires(`const x = { ProviderToken: "${RANDOM40}" };\n`), true);
  });
  it('FIRES: a sentence carrying a prefixed live-style key', async () => {
    assert.equal(await fires(`const x = { ProviderToken: "please use ${LIVE_KEY} here for the call" };\n`), true); // gluecron:allow-secret synthetic test fixture
  });
  it('FIRES: a sentence carrying a JWT-shaped run', async () => {
    assert.equal(await fires(`const x = { ProviderToken: "send Bearer ${JWT} with every request" };\n`), true); // gluecron:allow-secret synthetic test fixture
  });
  it('FIRES: a long high-entropy run among words', async () => {
    assert.equal(await fires(`const x = { ProviderToken: "use ${RANDOM40} for this" };\n`), true);
  });
  it('FIRES: underscores instead of spaces (same words, no whitespace)', async () => {
    assert.equal(await fires('const x = { ProviderToken: "the_provider_token_is_too_old;_check_the_box_clock" };\n'), true);
  });
  it('FIRES: a short multi-word value under a bare token slot stays a passphrase (pinned)', async () => {
    assert.equal(await fires('const token = "alpha bravo charlie";\n'), true);
    assert.equal(await fires('const token = "is this real";\n'), true);
  });
  it('FIRES: a multi-word value under a password or secret slot (not loosened)', async () => {
    assert.equal(await fires('const x = { password: "correct horse battery staple" };\n'), true);
    assert.equal(await fires('const x = { SECRET_TOKEN: "correct horse battery staple" };\n'), true);
    assert.equal(await fires('const x = { SECRET_TOKEN: "the sea is wide and blue and cold today" };\n'), true);
  });
  it('FIRES: the module\'s existing positive fixture, a plain token assignment', async () => {
    assert.equal(await fires(`const apiToken = "${RANDOM40}";\n`), true);
  });
});

describe('Token pattern: same-line and next-line verdicts agree', () => {
  const same = (key, v) => `const o = { ${key}: "${v}" };\n`;
  const next = (key, v) => `const o = {\n  ${key}:\n    "${v}",\n};\n`;
  const prose = 'the provider token is too old; check the box clock';
  it('prose is quiet on both layouts', async () => {
    assert.equal(await fires(same('ExpiredProviderToken', prose)), await fires(next('ExpiredProviderToken', prose)));
    assert.equal(await fires(next('ExpiredProviderToken', prose)), false);
  });
  it('a random value: the wrapped layout is not read by the line scanner at all', async () => {
    // Recall gap measured, not widened here: a value wrapped onto its own line
    // is invisible to every identifier-keyed rule. Pinned so a fix is a decision.
    assert.equal(await fires(same('ProviderToken', RANDOM40)), true);
    assert.equal(await fires(next('ProviderToken', RANDOM40)), false);
  });
});

// Review of 701f3744: every one of these fired on main and must keep firing.
const W12 = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
const PAD = 'one two three four five six';
describe('Token pattern: word lists, key-shaped runs and vendor stubs still fire', () => {
  const cases = {
    'mnemonic 12 under recoveryToken': `const recoveryToken = "${W12}";\n`,
    'mnemonic 24 under seedToken': `const seedToken = "${W12} ${W12}";\n`,
    'mnemonic under walletToken': `const walletToken = "${W12}";\n`,
    'diceware under apiToken': 'const apiToken = "correct horse battery staple purple monkey dishwasher";\n',
    'diceware under authToken': 'const authToken = "correct horse battery staple purple monkey dishwasher lamp";\n',
    'sentence-shaped under a credential slot': 'const apiToken = "please keep this value safe and private always";\n',
    'message-named slot, words only, no function words': `const InvalidToken = "${W12}";\n`,
    'letters-only run of 19 padded': `const apiToken = "${PAD} qzxvkjwmpdlhrtbnyfg";\n`,
    'letters-only run of 14 padded': `const apiToken = "${PAD} qzxvkjwmpdlhrt";\n`,
    'lowercase token in 4-letter groups': 'const apiToken = "qzxv kjwm pdlh rtbn yfgs mcvb qwer tyui";\n',
    'mixed run aB3dE5g padded': `const apiToken = "${PAD} aB3dE5g";\n`,
    'abcd1234 padded': `const apiToken = "${PAD} abcd1234";\n`,
    '11-char lowercase+digits padded': `const apiToken = "${PAD} abcdef12345";\n`,
    'hex 3f9a8c2e1b padded': `const apiToken = "${PAD} 3f9a8c2e1b";\n`,
    'credToken sentence': 'const credToken = "please keep this value safe and private always";\n',
    'secrets_token sentence': 'const secrets_token = "please keep this value safe and private always";\n',
    'sk-abc123 stub': 'const apiToken = "use sk-abc123 for the model see docs here please ok yes";\n',
    'hf_abc stub': 'const apiToken = "use hf_abc for the cloud see docs here please ok yes";\n',
    'dop_v1_abc stub': 'const apiToken = "use dop_v1_abc for the cloud see docs here please ok yes";\n',
    'glrt-abc stub': 'const apiToken = "use glrt-abc for the cloud see docs here please ok yes";\n',
    'Bearer abc.def': 'const apiToken = "send header Authorization: Bearer abc.def on every call please ok";\n',
  };
  for (const [name, src] of Object.entries(cases)) {
    it(`FIRES: ${name}`, async () => { assert.equal(await fires(src), true); });
  }
  it('FIRES: mnemonic under recovery_token in YAML', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-token-prose-yml-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/a.yml'), `recovery_token: "${W12}"\n`);
      const checks = [];
      await new SecretsModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
      assert.equal(checks.some((c) => !c.passed && c.name === 'secrets:src/a.yml'), true);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

// Re-review of 3b41a3e3: a run joined by `_`, `-` or `.` inside a sentence under a message-named slot
// fired on main and was quiet. Every row of the reviewer's h2/h3 harnesses that did is a fire test here.
describe('Token pattern: joined runs and announced values in a sentence still fire', () => {
  const JOINS = ['wandering_tiger_house_lamp', 'wandering-tiger-house-lamp', 'wandering.tiger.house.lamp',
    'Wandering_Tiger_House_Lamp', 'bacedofugimo_kelumapi', 'qbfmzhxwtgnle-qbfmz'];
  for (const j of JOINS) {
    // `error`-led slots are already exempt on main for kebab and dotted joins (isDescriptionSlot), so
    // errorToken is asserted only where main fires; the other slots are asserted for every join.
    const slots = ['invalidToken', 'expiredToken', 'InvalidToken'].concat(/[_]/.test(j) ? ['errorToken'] : []);
    for (const slot of slots) {
      it(`FIRES: ${slot} = "The token is ${j} so please do not share it."`, async () => {
        assert.equal(await fires(`const ${slot} = "The token is ${j} so please do not share it.";\n`), true);
      });
    }
  }
  const rows = {
    'use the token correct-horse-battery-staple': 'const invalidToken = "Please use the token correct-horse-battery-staple to sign in to the service.";\n',
    'use the token bacedofugimo': 'const invalidToken = "Please use the token bacedofugimo to sign in to the service.";\n',
    'zero-width separated kebab run': `const errorToken = "Your token is\u200bcorrect-horse-battery-staple\u200bkeep it safe please.";\n`,
    'kebab run in a typed map': 'const messages: Record<string,string> = { InvalidToken: "Your token is correct-horse-battery-staple keep it safe." };\n',
    'announced value, plain word': 'const invalidToken = "The token for this account is mildlypoke so please do not share it.";\n',
    'announced value, capitalised word': 'const invalidToken = "The password for this account is Banomekufi so please do not share it.";\n',
    'announced value, token: X': 'const invalidToken = "Here is the token: wanderingTigerHouse so please do not share it.";\n',
  };
  for (const [name, src] of Object.entries(rows)) it(`FIRES: ${name}`, async () => { assert.equal(await fires(src), true); });
  it('QUIET (kept): the two intended message strings and their direct variants', async () => {
    assert.equal(await fires('export const InvalidProviderToken = "The provider token you supplied is not valid.";\n'), false);
    assert.equal(await fires('const k = process.env.APNS_KEY_ID; const t = process.env.APNS_TEAM_ID;\nconst messages = { InvalidProviderToken: "APNS_KEY_ID / APNS_TEAM_ID do not match the .p8 key, or the key was revoked" };\n'), false);
    assert.equal(await fires('const m = { InvalidProviderToken: "The token is expired, sign in again to get a new one." };\n'), false);
  });
});

// Fourth review: the test is inverted. A value is prose only when EVERY token is a known message word.
const { isKnownWord, isMessageText, VOCABULARY } = require('../src/core/message-vocabulary');
const slotFires = (slot, v) => fires(`const ${slot} = "${v}";\n`);
describe('Token pattern: prose only when every token is a known message word', () => {
  it('the vocabulary is a frozen set of ordinary words, 1500 to 2500 of them', () => {
    assert.ok(VOCABULARY.size >= 1500 && VOCABULARY.size <= 2500, `size ${VOCABULARY.size}`);
    assert.throws(() => VOCABULARY.add('tiger'), TypeError);
    for (const w of ['horse', 'tiger', 'lamp', 'battery', 'staple', 'monkey', 'dishwasher', 'stoic', 'curie', 'purple', 'abandon', 'bapomedi']) {
      assert.equal(isKnownWord(w), false, w);
    }
  });
  it('strict suffix rule: a listed stem plus -s/-es/-ed/-d/-ing/-ly, nothing else', () => {
    for (const w of ['expired', 'tokens', 'tried', 'stopped', 'running', 'quickly', 'signing', 'supplied', 'matches']) assert.equal(isKnownWord(w), true, w);
    for (const w of ['tigers', 'lamped', 'horsing', 'bapomedis', 'sd']) assert.equal(isKnownWord(w), false, w);
  });
  const QUIET = {
    'plain sentence': 'The provider token you supplied is not valid.',
    'contractions': "We couldn't verify your token, so don't worry, it's safe to sign-in again.",
    'hyphenated': 'Please re-enter your password and sign-in again, e-mail support if it fails.',
    'possessive': "The user's token has expired, please request a new one.",
    'placeholder braces': 'Your token {name} has expired, please sign in again.',
    'placeholder percent': 'The token %s is not valid, please try again later.',
    'placeholder mustache': 'Sorry {{name}}, your session has expired and you must sign in again.',
    'placeholder dollar': 'The token ${name} is not valid, so please sign in again.',
    'placeholder colon': 'The token :name is not valid, so please sign in again.',
    'placeholder index': 'The token {0} is not valid, so please sign in again.',
    'ALL CAPS vocabulary words': 'SESSION EXPIRED, PLEASE SIGN IN AGAIN.',
    'a plain predicate': 'The token is valid and the key is missing.',
  };
  for (const [name, v] of Object.entries(QUIET)) it(`QUIET: ${name}`, async () => { assert.equal(await slotFires('InvalidToken', v), false); });
  const FIRE = {
    'letters, one symbol (!)': 'The value Xk!qZvJwMpDlHrTbN is not valid, so please sign in again.',
    'letters, one symbol ($)': 'The value Hq$ZvKmRtLwYpNxBcA is not valid, so please sign in again.',
    'digits and a symbol': 'The value 48*2913 is not valid, so please sign in again.',
    'a joined run': 'The token is wandering_tiger_house_lamp so please do not share it.',
    'a kebab run': 'The token is correct-horse-battery-staple so please do not share it.',
    'a dotted run': 'The token is tiger.lamp so please do not share it.',
    'a pronounceable non-word': 'The token is bapomedi so please do not share it.',
    'a pronounceable non-word, capitalised': 'The token is Banomekufi so please do not share it.',
    'camelCase': 'The token is wanderingTigerHouse so please do not share it.',
    'a non-ASCII run': 'The token is бапомеди so please do not share it.',
    'a zero-width character inside a word': 'The tok​en is not valid, so please sign in again.',
    'a backtick': 'The token `abc` is not valid, so please sign in again.',
    'an ALL_CAPS name the file does not read': 'The token API_SECRET_NAME is not valid, so please sign in again.',
    'a file extension outside the list': 'The token .p9 is not valid, so please sign in again.',
    'a placeholder with a digit': 'Your token {token1} has expired, please sign in again.',
    'two hyphens': 'The token is state-of-the-art so please do not share it.',
    'a hex run': 'The token is deadbeef so please do not share it.',
    'announce, then a vocabulary-free value': 'The token is valid; then use xq9 to sign in again please.',
  };
  for (const [name, v] of Object.entries(FIRE)) it(`FIRES: ${name}`, async () => { assert.equal(await slotFires('InvalidToken', v), true); });
  it('placeholders: only a bare interpolation of an ordinary word is accepted by the judge', () => {
    // Other shapes are already quiet on main through the format-template rule, so this is asserted on the judge.
    for (const v of ['Your token <token> has expired, please sign in again.', 'Your token {user_name} has expired, please sign in again.',
      'Your token {userName} has expired, please sign in again.', 'Your token {{user.name}} has expired, please sign in again.']) {
      assert.equal(isMessageText(v), false, v);
    }
  });
  it('FIRES: every vocabulary word but only two of them is not a sentence (fewer than three words)', () => {
    assert.equal(isMessageText('Token expired'), false);
  });
  it('FIRES: a list of vocabulary nouns with no function words (no sentence evidence)', () => {
    assert.equal(isMessageText('session account request response status version limit'), false);
  });
  it('limit, stated: a secret that is itself a sentence of vocabulary words is judged prose', async () => {
    assert.equal(await slotFires('InvalidToken', 'The token is expired and the key is missing.'), false);
  });
  it('consistency: the same sentence is quiet on one line and on the next', async () => {
    const v = 'The provider token you supplied is not valid.';
    assert.equal(await fires(`const o = {\n  InvalidProviderToken:\n    "${v}",\n};\n`), await slotFires('InvalidProviderToken', v));
  });
  it('perf: vocabulary words and a long run are judged in linear time (growth at 8x, not a millisecond ceiling)', async () => {
    await assertGrowsLinearly(assert, 'vocabulary words', (n) => { const big = 'the token is not valid, '.repeat(Math.ceil(n / 24)).slice(0, n); return () => isMessageText(big); }, { sizes: [125000, 1e6] });
    await assertGrowsLinearly(assert, 'long run', (n) => { const v = `${'a'.repeat(n)} is not valid`; return () => isMessageText(v); }, { sizes: [125000, 1e6] });
  });
});

// Fifth review: the prose test sees only the first literal, so the right-hand side must BE one string literal.
describe('Token pattern: the whole right-hand side must be one string literal', () => {
  const SECRET = 'Xk9qZ2mTpL3vN8wR5yB1cD7'; // synthetic, 23 characters, never a credential
  const MSG = 'the provider token is ';
  const WHOLE = 'the provider token is too old; check the box clock';
  // `%s`, `{}`, `${x}` and a parenthesised wrap are already quiet on main (the format-template and wrapper rules),
  // so they are not branch regressions and carry no row here; the forms below fire on main.
  const files = {
    'plain double-quoted literal (quiet twin)': [`const o = { InvalidProviderToken: "${WHOLE}" };\n`, false],
    'plain single-quoted literal (quiet twin)': [`const o = { InvalidProviderToken: '${WHOLE}' };\n`, false],
    'literal then a comma and the next entry (quiet twin)': [`const o = { InvalidProviderToken: "${WHOLE}", Other: 1 };\n`, false],
    'literal then a trailing comment (quiet twin)': [`const o = { InvalidProviderToken: "${WHOLE}" }; // shown to the user\n`, false],
    'literal as const (quiet twin)': [`const o = { InvalidProviderToken: "${WHOLE}" } as const;\n`, false],
    'a call wrapping the literal (quiet twin)': [`const m = t({ InvalidProviderToken: "${WHOLE}" });\n`, false],
    'plus another literal': [`const o = { InvalidProviderToken: '${MSG}' + '${SECRET}' };\n`, true],
    'plus an identifier': [`const o = { InvalidProviderToken: '${MSG}' + secret };\n`, true],
    'plus on the next line': [`const o = { InvalidProviderToken: '${MSG}' +\n  '${SECRET}' };\n`, true],
    '.concat(': [`const o = { InvalidProviderToken: '${MSG}'.concat('${SECRET}') };\n`, true],
    '.format( with arguments': [`InvalidProviderToken = "${MSG}{}".format("${SECRET}")\n`, true],
    'adjacent literals on one line': [`InvalidProviderToken = "${MSG}" "${SECRET}"\n`, true],
    'backslash continuation': [`InvalidProviderToken = "${MSG}" \\\n  "${SECRET}"\n`, true],
    'or-fallback literal': [`const o = { InvalidProviderToken: '${MSG}' || '${SECRET}' };\n`, true],
    'no closing quote on the line': [`const o = { InvalidProviderToken: '${MSG}\n`, true],
  };
  for (const [name, [src, expected]] of Object.entries(files)) {
    it(`${expected ? 'FIRES' : 'QUIET'}: ${name}`, async () => { assert.equal(await fires(src), expected); });
  }
});

// Delta review of 61e10088: the whole-right-hand-side test must be positive and total (comments, blank lines, closers).
describe('Token pattern: comments, blank lines and closers cannot hide an operand', () => {
  const SECRET = 'Xk9qZ2mTpL3vN8wR5yB1cD7'; // synthetic, never a credential
  const P = 'the provider token is ';
  const K = 'InvalidProviderToken';
  const obj = (rhs) => `const o = {\n  ${K}: ${rhs}\n};\n`;
  const rows = {
    'block comment then plus': [obj(`'${P}' /* c */ + '${SECRET}'`), true],
    'two block comments then plus': [obj(`'${P}' /* a */ /* b */ + '${SECRET}'`), true],
    'blank line then plus (LF)': [obj(`'${P}'\n\n+ '${SECRET}'`), true],
    'blank line then plus (CRLF)': [obj(`'${P}'\n\n+ '${SECRET}'`).replace(/\n/g, '\r\n'), true],
    'line comment then plus on the next line': [obj(`'${P}' // c\n + '${SECRET}'`), true],
    'comment-only line then plus': [obj(`'${P}'\n// c\n+ '${SECRET}'`), true],
    'only a closer after the literal, plus next line': [`x({${K}: '${P}')\n + '${SECRET}';\n`, true],
    'a closer and a comment, plus next line': [`x({${K}: '${P}') /* c */\n + '${SECRET}';\n`, true],
    'unterminated block comment': [obj(`'${P}' /* c + '${SECRET}'`), true],
    'code after a block comment': [obj(`'${P}' /* c */ x + '${SECRET}'`), true],
    'dot call on the next line': [obj(`'${P}'\n.concat('${SECRET}')`), true],
    'twenty blank lines then plus': [obj(`'${P}'${'\n'.repeat(21)}+ '${SECRET}'`), true],
    'literal, line comment, then a normal next key (quiet twin)': [`const o = {\n  ${K}: '${P}too old' // note\n  , b: 1\n};\n`, false],
    'literal, block comment, comma (quiet twin)': [`const o = {\n  ${K}: '${P}too old' /* c */,\n  b: 1\n};\n`, false],
    'literal, blank line, next key (quiet twin)': [`const o = {\n  ${K}: '${P}too old'\n\n  , b: 1\n};\n`, false],
    'literal, blank line, closing brace (quiet twin)': [obj(`'${P}too old'\n`), false],
    'wrapped call then an unrelated statement (quiet twin)': [`x({${K}: '${P}too old'})\nconst next = 1;\n`, false],
    'literal then a comment-only line then a closer (quiet twin)': [obj(`'${P}too old'\n// note\n`), false],
    'literal on the last line (quiet twin)': [`const o = { ${K}: '${P}too old'}`, false],
  };
  for (const [name, [src, expected]] of Object.entries(rows)) {
    it(`${expected ? 'FIRES' : 'QUIET'}: ${name}`, async () => { assert.equal(await fires(src), expected); });
  }
});

// Delta review of ccbf4f76: a WORD operator on the next line carries the expression on too, so the next line
// is an accept list (a closer, a new key, a statement keyword), not a reject list.
describe('Token pattern: the next line must positively end the entry', () => {
  const SECRET = 'Xk9qZ2mTpL3vN8wR5yB1cD7'; // synthetic, never a credential
  const P = 'the provider token is ';
  const K = 'InvalidProviderToken';
  const call = (next, lit = `"${P}too old"`) => `f(\n  ${K}=${lit}\n  ${next}\n)\n`;
  const rows = {
    'next-line and': [call(`and "${SECRET}"`, `"${P}"`), true],
    'next-line or': [call(`or "${SECRET}"`, `"${P}"`), true],
    'next-line if x else': [call(`if x else "${SECRET}"`, `"${P}"`), true],
    'next-line in': [call(`in "${SECRET}"`, `"${P}"`), true],
    'next-line instanceof': [call(`instanceof "${SECRET}"`, `"${P}"`), true],
    'next-line minus': [call(`- "${SECRET}"`, `"${P}"`), true],
    'next-line equals': [call(`= "${SECRET}"`, `"${P}"`), true],
    'next-line caret': [call(`^ "${SECRET}"`, `"${P}"`), true],
    'next-line ampersand': [call(`& "${SECRET}"`, `"${P}"`), true],
    'next-line leading or (Ruby)': [`${K} = "${P}"\n  or "${SECRET}"\n`, true],
    'next-line call statement': [`x({${K}: '${P}too old'})\nconsole.log(1)\n`, true],
    'next key, bare': [`const o = {\n  ${K}: '${P}too old'\n  other: 1\n};\n`, false],
    'next key, quoted': [`const o = {\n  ${K}: '${P}too old'\n  "other": 1\n};\n`, false],
    'next key, assignment': [`${K} = "${P}too old"\nother = 1\n`, false],
    'closing brace': [`const o = {\n  ${K}: '${P}too old'\n};\n`, false],
    'closing bracket': [`const o = [{\n  ${K}: '${P}too old'\n}\n];\n`, false],
    'closing paren': [`f(\n  ${K}="${P}too old"\n)\n`, false],
    'return statement': [`function g() {\n  const m = { ${K}: '${P}too old' }\n  return m;\n}\n`, false],
    'const statement': [`x({${K}: '${P}too old'})\nconst next = 1;\n`, false],
    'yaml next key': [`${K}: "${P}too old"\nnext_key: 1\n`, false],
    'last line of the file': [`const o = { ${K}: '${P}too old'}`, false],
  };
  for (const [name, [src, expected]] of Object.entries(rows)) {
    it(`${expected ? 'FIRES' : 'QUIET'}: ${name}`, async () => { assert.equal(await fires(src), expected); });
  }
});
