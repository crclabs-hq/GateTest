'use strict';

// Sazvy (apps/api/src/middleware/verified-email.ts:33): a UI-copy map
// `create_api_key: "create an API key"` was blocked as an "API Key". The slot
// NAME matches the identifier-keyed rule; the VALUE is an English sentence. The
// exemption is tied to the value's own evidence (every token an ordinary
// message word, function words in a quarter: src/core/message-vocabulary.js),
// never to the file or the object name, and never to a passphrase slot.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecretsModule = require('../src/modules/secrets');

async function fires(source, file = 'src/a.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-copy-value-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source);
    const checks = [];
    await new SecretsModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.some((c) => !c.passed && c.name === `secrets:${file}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Synthetic bodies built by concatenation: no real-looking secret sits in the source.
const RANDOM32 = ['a8f3', 'k2Zq', '9xLm', 'P4vB', 'n7Rt', 'Wc5Y', 'dH1e', 'Js6U'].join('');
const SK_LIVE = ['sk', 'live', 'Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8'].join('-');
const AKIA = ['AK', 'IA', 'Z7QW3MNB5XK2PL9D'].join('');
const GHP = ['gh', 'p_', 'Zk4Qm8Wn2Xc6Vb0Ty3Ru7Ei1Op5As9Df2Gh'].join('');

describe('API Key pattern: an English sentence value is not a key', () => {
  it('QUIET: the Sazvy line and its siblings', async () => {
    assert.equal(await fires('  create_api_key: "create an API key",\n'), false);
    assert.equal(await fires('const API_KEY_COPY = { apiKey: "Your API key" }\n'), false);
    assert.equal(await fires('const API_KEY_COPY = {\n  apiKey: "Your API key",\n}\n'), false);
    assert.equal(await fires('  api_key_label: "API key (optional)",\n'), false);
    assert.equal(await fires('  api_key: "abc def",\n'), false);
  });

  it('QUIET: the whole Sazvy map', async () => {
    assert.equal(await fires([
      'export const VERIFIED_EMAIL_ACTION_COPY: Record<VerifiedEmailAction, string> = {',
      '  create_api_key: "create an API key",',
      '  invite_member: "invite a team member",',
      '};',
      '',
    ].join('\n')), false);
  });

  it('FIRES: vendor and random keys under the same slot names', async () => {
    assert.equal(await fires(`  api_key: "${SK_LIVE}",\n`), true);
    assert.equal(await fires(`  apiKey = "${AKIA}"\n`), true);
    assert.equal(await fires(`  API_KEY: "${RANDOM32}",\n`), true);
    assert.equal(await fires(`  api_key: "${GHP}",\n`), true);
    assert.equal(await fires(`  create_api_key: "${RANDOM32}",\n`), true);
  });

  it('FIRES: adversarial values that look a little like words', async () => {
    assert.equal(await fires('  api_key: "Xk9fQ2mZ7pL4vB8n",\n'), true);
    // a sentence with a key pasted into it: the digits and capitals are not message words
    assert.equal(await fires(`  create_api_key: "use the key ${RANDOM32} for this",\n`), true);
    // the sentence is only the first operand of a concatenation
    assert.equal(await fires(`  create_api_key: "create an API key " + "${RANDOM32}",\n`), true);
    // a passphrase slot never takes the exemption
    assert.equal(await fires('  api_key_secret: "enter your API key here",\n'), true);
  });

  it('FIRES: a bare key slot never takes the exemption, whatever the sentence (adversarial review of 09c30cb)', async () => {
    assert.equal(await fires('  apiKey: "Your API key",\n'), true);
    assert.equal(await fires('api_key: "let me in"\n'), true);
    assert.equal(await fires('apiKey = "you are not allowed"\n'), true);
    assert.equal(await fires("api_key = 'Let Me In'\n"), true);
    assert.equal(await fires('const x = { apiKey: "password is the key" }\n'), true);
    assert.equal(await fires('const x = { x_api_key: "who are you" }\n'), true);
    assert.equal(await fires('apiKey = "let me in" // sk\n'), true);
    assert.equal(await fires('const OTHER = {\n  apiKey: "I am the one",\n}\n'), true);
  });

  it('FIRES: an object name that merely ends in the letters of a copy word (CONTEXT, pretext)', async () => {
    assert.equal(await fires('const CONTEXT = { apiKey: "let me in" }\n'), true);
    assert.equal(await fires('const CONTEXT = {\n  apiKey: "let me in",\n}\n'), true);
    assert.equal(await fires('const context = { api_key: "let me in" }\n'), true);
    assert.equal(await fires('const pretext = {\n  api_key: "let me in",\n}\n'), true);
    assert.equal(await fires('const textbox = { apiKey: "let me in" }\n'), true);
    assert.equal(await fires('const newer_api_key = "let me in"\n'), true);
  });

  it('QUIET: whole-word copy names, camelCase and snake', async () => {
    assert.equal(await fires('const settingsText = { apiKey: "Your API key" }\n'), false);
    assert.equal(await fires('const BILLING_LABELS = {\n  apiKey: "Your API key",\n}\n'), false);
  });

  it('FIRES: the same sentences in Python and YAML (a .env file is flagged as tracked regardless of value, so it proves nothing here)', async () => {
    assert.equal(await fires('api_key = "let me in"\n', 'app/a.py'), true);
    assert.equal(await fires('API_KEY = "you are not allowed"\n', 'app/a.py'), true);
    assert.equal(await fires('api_key: "let me in"\n', 'conf/a.yml'), true);
    assert.equal(await fires('api_key: "let me in"\n', 'conf/a.yaml'), true);
  });
});
