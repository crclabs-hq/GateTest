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
    assert.equal(await fires('const messages = { InvalidProviderToken: "APNS_KEY_ID / APNS_TEAM_ID do not match the .p8 key, or the key was revoked" };\n'), false);
    assert.equal(await fires('const m = { InvalidProviderToken: "The token is expired, sign in again to get a new one." };\n'), false);
  });
});
