'use strict';

// The MCP key e-mail tells the customer a retry's key replaces an earlier one, and gives the true
// lost-key route (ask support; no cancel-and-resubscribe). Control: the stale line is gone and the
// key itself is still in the message.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { SUPPORT_EMAIL } = require('../website/app/lib/site-url');

describe('sendApiKeyEmail copy', () => {
  it('says the key replaces earlier ones and that support replaces a lost key', async () => {
    const transportPath = require.resolve('../website/app/lib/mail-transport');
    const mailerPath = require.resolve('../website/app/lib/digest-mailer');
    const sent = [];
    const savedTransport = require.cache[transportPath];
    const savedMailer = require.cache[mailerPath];
    require.cache[transportPath] = { id: transportPath, filename: transportPath, loaded: true, children: [], paths: [],
      exports: { mailConfigured: () => true, deliver: async (m) => { sent.push(m); return { ok: true, id: 'x' }; } } };
    delete require.cache[mailerPath];
    try {
      const key = 'gtmcp_' + 'ab'.repeat(32);
      const out = await require('../website/app/lib/digest-mailer').sendApiKeyEmail({ to: 'dev@acme.example', apiKey: key });
      assert.equal(out.ok, true);
      for (const body of [sent[0].html, sent[0].text]) {
        assert.match(body, /This key replaces any earlier key we sent for this subscription\./);
        assert.ok(body.includes(SUPPORT_EMAIL));
        assert.match(body, /replace it with a new one/);
        assert.ok(!/resubscribe|regenerate/i.test(body), 'the stale lost-key line is gone');
        assert.ok(body.includes(key), 'control: the key is in the message');
      }
    } finally {
      if (savedTransport) require.cache[transportPath] = savedTransport; else delete require.cache[transportPath];
      if (savedMailer) require.cache[mailerPath] = savedMailer; else delete require.cache[mailerPath];
    }
  });
});
