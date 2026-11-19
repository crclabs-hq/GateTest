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
