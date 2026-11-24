'use strict';

// Merjax PR 10341 / 10337 (src/lib/security/credential-label.ts, workflow-branch-alert.ts): a map from credential
// KINDS to English nouns (`deploy_token: "a deploy token"`) was blocked as a hardcoded "Token". The exemption is
// tied to the value's own evidence: a lower-case article, plain letters-only words, the last a credential noun.
// Never the file name or the variable name; vendor-prefixed and high-entropy values keep firing.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecretsModule = require('../src/modules/secrets');
const { namesACredentialKind } = require('../src/core/secret-value-shape');

async function fires(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-kind-label-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.ts'), source);
    const checks = [];
    await new SecretsModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.some((c) => !c.passed && c.name === 'secrets:src/a.ts');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Synthetic bodies, never real credentials.
const RANDOM40 = ['k9Qz', 'Xp2L', 'mR7v', 'Tn4W', 'b8Yd', 'H3cF', 'j6Ns', 'U5aE', 'q1Gh', 'Zc0P'].join('');
const GHP = `ghp_${RANDOM40.slice(0, 36)}`; // secrets-ok synthetic test fixture, not a credential
const GLPAT = `glpat-${RANDOM40.slice(0, 20)}`; // secrets-ok synthetic test fixture, not a credential

describe('credential-kind label map', () => {
  it('QUIET: the Merjax map (kind -> English noun)', async () => {
    assert.equal(await fires([
      'const CREDENTIAL_LABELS: Record<string, string> = {',
      '  pat: "a personal access token",',
      '  install_token: "an app installation token",',
      '  deploy_token: "a deploy token",',
      '  repo_token: "a repository token",',
      '  workflow_token: "a CI workflow token",',
      '  oauth: "an OAuth app grant",',
      '  session: "a signed-in web session",',
      '};', ''].join('\n')), false);
  });
  it('FIRES: a vendor-prefixed value in the same slots', async () => {
    assert.equal(await fires(`const m = { pat: "${GHP}" };\n`), true);
    assert.equal(await fires(`const m = { deploy_token: "${GLPAT}" };\n`), true);
    assert.equal(await fires(`const m = { install_token: "${GHP}" };\n`), true);
  });
  it('FIRES: a high-entropy 32+ character value', async () => {
    assert.equal(await fires(`const m = { deploy_token: "${RANDOM40}" };\n`), true);
  });
  it('FIRES: a single-word value with entropy', async () => {
    assert.equal(await fires('const m = { deploy_token: "kQzXpLmRtNvWbYdH" };\n'), true);
  });
  it('FIRES: an article phrase that hides a key-length run or a digit', async () => {
    assert.equal(await fires(`const m = { deploy_token: "a deploy ${RANDOM40} token" };\n`), true);
    assert.equal(await fires('const m = { deploy_token: "a deploy9 token" };\n'), true);
  });
  it('FIRES: passphrases in any slot, article phrases ending in a credential noun included', async () => {
    assert.equal(await fires('const m = { password: "an admin password" };\n'), true);
    assert.equal(await fires('const m = { password: "a deploy token" };\n'), true);
    assert.equal(await fires('const m = { deploy_token: "the correct horse battery key" };\n'), true);
    assert.equal(await fires('const m = { deploy_token: "a correct horse battery staple secret" };\n'), true);
    assert.equal(await fires('const m = { deploy_token: "a Zebra Quartz Mango Plum token" };\n'), true);
    assert.equal(await fires('const m = { deploy_token: "a Zebra Quartz token" };\n'), true);
    assert.equal(await fires('const m = { deploy_token: "an xkcdhorsebattery token" };\n'), true);
  });
  it('FIRES: a phrase that does not end in a credential noun', async () => {
    assert.equal(await fires('const m = { deploy_token: "a correct horse battery staple" };\n'), true);
  });
});

describe('namesACredentialKind (the shape, alone)', () => {
  it('a password-named slot never takes the label exemption', () => {
    for (const slot of ['password', 'userPassword', 'DB_PASSWD', 'pwd', 'passphrase']) assert.equal(namesACredentialKind('a deploy token', slot), false);
    assert.equal(namesACredentialKind('a deploy token', 'deploy_token'), true);
  });
  for (const v of ['a deploy token', 'an SSH key', 'a CI workflow token', 'an OAuth app grant', 'a signed-in web session']) {
    it(`label: ${v}`, () => assert.equal(namesACredentialKind(v), true));
  }
  for (const v of ['deploy token', 'a token', 'A deploy token', GHP, GLPAT, RANDOM40, 'a deploy_token', 'a deploy token 2', 'a xK9qZ token', 'the quick brown fox', 'an admin password', 'the correct horse battery key', 'a Zebra Quartz Mango token', 'an xkcdhorsebattery token']) {
    it(`not a label: ${v.slice(0, 30)}`, () => assert.equal(namesACredentialKind(v), false));
  }
});

describe('action label (verb + article phrase), Sazvy create_api_key: "create an API key"', () => {
  it('QUIET: the verb is the slot first word', async () => {
    assert.equal(await fires([
      'const L = {',
      '  create_api_key: "create an API key",',
      '  revoke_token: "revoke the deploy token",',
      '  rotate_secret: "rotate a webhook secret",',
      '};', ''].join('\n')), false);
  });
  it('FIRES: the verb is not in the slot, or the slot is a password', async () => {
    assert.equal(await fires('const m = { api_key: "create an API key" };\n'), true);
    assert.equal(await fires('const m = { token: "use the admin key" };\n'), true);
    assert.equal(await fires('const m = { password: "reset the admin password" };\n'), true);
    assert.equal(await fires('const m = { reset_password: "reset the admin password" };\n'), true);
  });
  it('FIRES: no article, title case, or diceware of 5+ words after the verb', async () => {
    assert.equal(await fires('const m = { token: "rotate correct horse battery key" };\n'), true);
    assert.equal(await fires('const m = { rotate_token: "rotate correct horse battery key" };\n'), true);
    assert.equal(await fires('const m = { secret: "Create An Api Key" };\n'), true);
    assert.equal(await fires('const m = { create_secret: "create a correct horse battery staple key" };\n'), true);
  });
  it('shape alone', () => {
    assert.equal(namesACredentialKind('create an API key', 'createApiKey'), true);
    assert.equal(namesACredentialKind('create an API key', 'api_key'), false);
    assert.equal(namesACredentialKind('create an API key'), false);
  });
});
