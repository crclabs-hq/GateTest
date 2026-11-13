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
});
