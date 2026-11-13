'use strict';
// Item 7: webhookPayload follows aliases and destructures of the request body.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const WebhookPayload = require('../src/modules/webhook-payload');

async function unvalidated(handlerBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-wh-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/routes.js'), `app.post('/webhooks/stripe', async (req, res) => {\n${handlerBody}\n  res.sendStatus(200);\n});\n`);
    const names = [];
    await new WebhookPayload().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    return names;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('webhookPayload aliases and destructuring (item 7)', () => {
  it('flags the baseline req.body.prop', async () => {
    assert.deepStrictEqual(await unvalidated('  await db.save(req.body.data.object.id);'), ['unvalidated']);
  });

  it('flags an alias of req.body used in the handler', async () => {
    assert.deepStrictEqual(await unvalidated('  const event = req.body;\n  await db.save(event.data.object.id);'), ['unvalidated']);
    assert.deepStrictEqual(await unvalidated('  let payload = req.body as any;\n  await db.save(payload);'), ['unvalidated']);
  });

  it('flags a destructure of the raw body', async () => {
    assert.deepStrictEqual(await unvalidated('  const { data, type } = req.body;\n  await db.save(data.object.id, type);'), ['unvalidated']);
  });

  it('stays quiet when the alias goes through a schema or a signature check', async () => {
    assert.deepStrictEqual(await unvalidated('  const event = req.body;\n  const ok = EventSchema.safeParse(event);\n  if (!ok.success) return;\n  await db.save(ok.data.id);'), []);
    assert.deepStrictEqual(await unvalidated('  const event = EventSchema.parse(req.body);\n  await db.save(event.data.object.id);'), []);
    assert.deepStrictEqual(await unvalidated('  const event = stripe.webhooks.constructEvent(req.body, sig, secret);\n  await db.save(event.data.object.id);'), []);
    assert.deepStrictEqual(await unvalidated('  const { data } = EventSchema.parse(req.body);\n  await db.save(data.object.id);'), []);
  });

  it('stays quiet when the alias is never used', async () => {
    assert.deepStrictEqual(await unvalidated('  const event = req.body;\n  await db.touch();'), []);
  });

  it('internal notify / push endpoints are not webhooks; an authenticated callback is a warning; an open Slack events receiver is an error', async () => {
    const run = async (route, bodyCode) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-wh-'));
      try {
        fs.mkdirSync(path.join(root, 'src'));
        fs.writeFileSync(path.join(root, 'src/routes.js'), `app.post('${route}', async (req, res) => {\n${bodyCode}\n});\n`);
        const sev = [];
        await new WebhookPayload().run({ addCheck: (n, p, d = {}) => { if (p === false) sev.push(d.severity); } }, { projectRoot: root });
        return sev;
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    };
    // jarvis deck-server.js:237 and gateway-server.js:173: internal notify behind an auth/local gate
    assert.deepStrictEqual(await run('/internal/notify', "  if (!isLocalDirect(req) && !isAuthed(req)) return res.status(403).end();\n  const { id, level = 'info', title } = req.body || {};\n  push(title);"), []);
    // deck-server.js:323: push subscription (path says push, not webhook), validated by validSubscription
    assert.deepStrictEqual(await run('/api/push/subscribe', "  if (!isAuthed(req)) return res.status(403).end();\n  const { subscription, label } = req.body || {};\n  save(subscription);"), []);
    // orchestrator.js:1362: a callback authenticated by a per-job token header
    assert.deepStrictEqual(await run('/dispatch/callback', "  const provided = req.header('X-Jarvis-Token');\n  const { jobId, ok, summary } = req.body || {};\n  save(jobId, ok, summary);"), ['warning']);
    // slack-bridge.js:948: a real webhook receiver with no signature check
    assert.deepStrictEqual(await run('/slack/events', "  const { type, challenge, event } = req.body;\n  handle(event.text);"), ['error']);
    // control: the same Slack receiver with a signature check is quiet
    assert.deepStrictEqual(await run('/slack/events', "  verifySlackSignature(req.headers['x-slack-signature'], req.rawBody);\n  const { type, event } = req.body;\n  handle(event.text);"), []);
  });
});
