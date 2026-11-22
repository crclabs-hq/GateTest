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
    assert.equal(await fires('const E = { MissingAccessToken: "you need to sign in again before you can continue" };\n'), false);
    assert.equal(await fires('const t = { csrfToken: "this form has expired, please reload the page and try again" };\n'), false);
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
