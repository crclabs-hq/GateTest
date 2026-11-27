'use strict';

// Nyilo false positive: `IMPORT_AGENT_TOKEN = "SiteImport"` is a crawler
// user-agent product token. The name segment `agent` is identity, matched as
// a whole word (`agentic` is not `agent`); the value must still be a brand word.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecretsModule = require('../src/modules/secrets');

async function fires(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-agent-tok-'));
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

// Built at run time: the random-looking value is never a literal in this file.
const RANDOM32 = ['k9Qz', 'Xp2L', 'mR7v', 'Tn4W', 'b8Yd', 'H3cF', 'j6Ns', 'U5aE'].join('');

describe('agent token slots name a user-agent identity', () => {
  it('QUIET: IMPORT_AGENT_TOKEN = "SiteImport"', async () => {
    assert.equal(await fires('export const IMPORT_AGENT_TOKEN = "SiteImport";\n'), false);
  });
  it('QUIET: USER_AGENT_TOKEN = "MyBot"', async () => {
    assert.equal(await fires('const USER_AGENT_TOKEN = "MyBot";\n'), false);
  });
  it('FIRES: AGENT_TOKEN holding a 32-character random value', async () => {
    assert.equal(RANDOM32.length, 32);
    assert.equal(await fires(`const AGENT_TOKEN = "${RANDOM32}";\n`), true);
  });
  it('FIRES: AGENTIC_TOKEN = "SiteImport" (agentic is not agent)', async () => {
    assert.equal(await fires('const AGENTIC_TOKEN = "SiteImport";\n'), true);
  });
});

// The same line is judged by the second secret rule, `security:secret` (Nyilo daily scan 2026-11-22).
const SecurityModule = require('../src/modules/security');

async function securityFires(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-agent-tok-sec-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/net.ts'), source);
    const checks = [];
    await new SecurityModule().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.some((c) => !c.passed && /^security:secret:/.test(c.name));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('security:secret agrees: a name match alone is not evidence', () => {
  it('QUIET: export const IMPORT_AGENT_TOKEN = "SiteImport" used in a User-Agent', async () => {
    assert.equal(await securityFires('export const IMPORT_AGENT_TOKEN = "SiteImport";\nexport const UA = `Mozilla/5.0 (compatible; ${IMPORT_AGENT_TOKEN}/1.0)`;\n'), false);
  });
  it('FIRES: API_TOKEN holding a 32-character random value', async () => {
    assert.equal(await securityFires(`const API_TOKEN = "${RANDOM32}";\n`), true);
  });
  it('FIRES: AGENTIC_TOKEN = "SiteImport" (agentic is not agent)', async () => {
    assert.equal(await securityFires('const AGENTIC_TOKEN = "SiteImport";\n'), true);
  });
});

// Tallrig issue #26237: an env-var NAME as a key, a human label as its value.
describe('a value that labels its own slot is not a credential (const and object property)', () => {
  const LABEL_TABLE = 'export const LEGACY_NAMES: Record<string, string> = {\n  WEBHOOK_SECRET: "Webhook signing secret",\n  OTHER_NAME: "Something else",\n};\n';
  const LABEL_CONST = 'const WEBHOOK_SECRET = "Webhook signing secret";\n';
  it('QUIET: WEBHOOK_SECRET: "Webhook signing secret" as an object property, both secret rules', async () => {
    assert.equal(await fires(LABEL_TABLE), false);
    assert.equal(await securityFires(LABEL_TABLE), false);
  });
  it('QUIET: const WEBHOOK_SECRET = "Webhook signing secret", both secret rules', async () => {
    assert.equal(await fires(LABEL_CONST), false);
    assert.equal(await securityFires(LABEL_CONST), false);
  });
  it('FIRES: WEBHOOK_SECRET holding a 32-character random value, property and const, both rules', async () => {
    const prop = `export const T = {\n  WEBHOOK_SECRET: "${RANDOM32}",\n};\n`;
    const decl = `const WEBHOOK_SECRET = "${RANDOM32}";\n`;
    for (const src of [prop, decl]) {
      assert.equal(await fires(src), true, src);
      assert.equal(await securityFires(src), true, src);
    }
  });
  it('FIRES: a phrase that does not restate the slot is still a passphrase (DB_PASSWORD = "my secret garden")', async () => {
    assert.equal(await fires('const DB_PASSWORD = "my secret garden";\n'), true);
  });
});

// Nyilo daily scan 2026-11-22: a crawler's user-agent product string (`NyiloImport/1.0`) in an agent slot.
describe('a user-agent product string in an agent slot is a name (Nyilo CRAWLER_AGENT)', () => {
  const both = async (src) => [await fires(src), await securityFires(src)];
  it('QUIET: CRAWLER_AGENT_TOKEN / CRAWLER_AGENT_KEY / UA_TOKEN = "NyiloImport/1.0", both secret rules', async () => {
    for (const name of ['CRAWLER_AGENT_TOKEN', 'CRAWLER_AGENT_KEY', 'UA_TOKEN', 'USER_AGENT_KEY']) {
      assert.deepEqual(await both(`export const ${name} = 'NyiloImport/1.0';\n`), [false, false], name);
    }
  });
  it('FIRES: a real token in the same slots (random value, and a random value with a slash)', async () => {
    for (const v of [RANDOM32, 'k9QzXp2L/mR7vTn4Wb8Y']) {
      assert.deepEqual(await both(`const CRAWLER_AGENT_TOKEN = "${v}";\n`), [true, true], v);
    }
  });
  it('FIRES: a product/version string in a slot that does not name an identity (API_KEY)', async () => {
    assert.deepEqual(await both('const API_KEY = "NyiloImport/1.0";\n'), [true, true]);
  });
  it('FIRES: AGENT_SECRET keeps firing (secret slots never take the exemption)', async () => {
    assert.equal(await fires('const AGENT_SECRET = "NyiloImport/1.0";\n'), true);
  });
});

// valueLabelsSlot (name-to-label exemption) own control pair, and the UA-product exemption's attack neighbours.
describe('label-shaped slots and product-shaped values never hide a real secret', () => {
  const both = async (src) => [await fires(src), await securityFires(src)];
  it('FIRES: a real secret in a slot whose name reads like the label (WEBHOOK_SIGNING_SECRET)', async () => {
    for (const v of ['whsec_' + RANDOM32, RANDOM32]) {
      assert.deepEqual(await both(`export const T = {\n  WEBHOOK_SIGNING_SECRET: "${v}",\n};\n`), [true, true], v);
    }
    // phrases with spaces are the secrets rule's (the security rule does not read prose)
    for (const v of ['Webhook signing secret ' + RANDOM32, 'Webhook signing secret 8fK2']) {
      assert.equal(await fires(`export const T = {\n  WEBHOOK_SIGNING_SECRET: "${v}",\n};\n`), true, v);
    }
  });
  it('FIRES: a label that leaves a slot word out, or has a digit or symbol, is not a label', async () => {
    for (const v of ['Signing phrase here', 'Webhook secret 8', 'Webhook-signing-secret']) {
      assert.equal(await fires(`const WEBHOOK_SECRET = "${v}";\n`), true, v);
    }
  });
  it('FIRES: credential-shaped values with a /1.0 suffix in agent slots (sk_live, ghp_, xoxb, AKIA, bearer, hex)', async () => {
    for (const v of ['sk_live/1.0', 'sk_live_' + RANDOM32 + '/1.0', 'ghp_Ab3dEf9h/1.0', 'xoxb-12345-abc/1.0', 'AKIAIOSFODNN7EXAMP/1.0', 'a3f9c2d1e5b7/1.0', RANDOM32 + 'abc/1.2.3']) {
      assert.deepEqual(await both(`const AGENT_TOKEN = "${v}";\n`), [true, true], v);
    }
  });
});
