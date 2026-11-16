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
    assert.deepStrictEqual(await run('/dispatch/callback', "  const provided = req.header('X-Jarvis-Token');\n  const { jobId, ok, summary } = req.body || {};\n  if (!provided) return res.status(401).json({ error: 'unauthorized' });\n  const expected = await lookup(jobId);\n  if (!expected || provided !== expected) return res.status(401).json({ error: 'unauthorized' });\n  save(jobId, ok, summary);"), ['warning']);
    // slack-bridge.js:948: a real webhook receiver with no signature check
    assert.deepStrictEqual(await run('/slack/events', "  const { type, challenge, event } = req.body;\n  handle(event.text);"), ['error']);
    // control: the same Slack receiver with a signature check is quiet
    assert.deepStrictEqual(await run('/slack/events', "  if (!verifySlackSignature(req.headers['x-slack-signature'], req.rawBody)) return res.sendStatus(401);\n  const { type, event } = req.body;\n  handle(event.text);"), []);
  });

});

describe('webhookPayload credits verification only when it gates the body use (round 4)', () => {
  const run = async (files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-wh4-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      for (const [n, src] of Object.entries(files)) fs.writeFileSync(path.join(root, 'src', n), src);
      const out = [];
      await new WebhookPayload().run({ addCheck: (n, p, d = {}) => { if (p === false) out.push(`${d.severity}:${(d.message || '').includes('never verified') ? 'never-verified' : 'unvalidated'}`); } }, { projectRoot: root });
      return out;
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  const route = (p, body, mw = '') => `app.post('${p}',${mw} async (req, res) => {\n${body}\n});\n`;

  it('a signature header that is only READ, or only mentioned in a comment, is not verification', async () => {
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/a1', "  const sig = req.headers['x-hub-signature'];\n  const { id, amount } = req.body;\n  credit(id, amount);") }), ['error:never-verified']);
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/a1', "  // x-hub-signature is checked upstream\n  credit(req.body.id, req.body.amount);") }), ['error:unvalidated']);
  });

  it('verification that exits on failure before the body use is credited', async () => {
    const hmac = "  const sig = req.headers['x-hub-signature-256'];\n  const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');\n  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return res.sendStatus(401);\n  credit(req.body.id);";
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/a', hmac) }), []);
    const stripeTry = "  let event;\n  try {\n    event = stripe.webhooks.constructEvent(req.body, sig, secret);\n  } catch (e) {\n    return res.status(400).send('bad');\n  }\n  credit(event.data.object.id);";
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/s', stripeTry) }), []);
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/s', "  const event = stripe.webhooks.constructEvent(req.body, sig, secret);\n  credit(event.id);") }), []);
  });

  it('a bare boolean-style verifier statement (result ignored) is not credited either', async () => {
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/s', "  verifySlackSignature(req.headers['x-slack-signature'], req.rawBody);\n  credit(req.body.id);") }), ['error:never-verified']);
  });

  it('the same verification with an empty catch that falls through, or in ANOTHER handler, does not count', async () => {
    const swallowed = "  let event;\n  try {\n    event = stripe.webhooks.constructEvent(req.body, sig, secret);\n  } catch (e) {}\n  credit(req.body.id);";
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/s', swallowed) }), ['error:unvalidated']);
    const other = route('/webhook/one', "  const event = stripe.webhooks.constructEvent(req.body, sig, secret);\n  credit(event.id);") + route('/webhook/two', "  credit(req.body.id);");
    assert.deepStrictEqual(await run({ 'a.js': other }), ['error:unvalidated']);
  });

  it('an auth gate downgrades to a warning only when its failure exits before the body use', async () => {
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/c', "  if (!isAuthed(req)) return res.sendStatus(401);\n  credit(req.body.id);") }), ['warning:unvalidated']);
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/c', "  credit(req.body.id);", ' requireAuth,') }), ['warning:unvalidated']);
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/c', "  const t = req.header('x-api-token');\n  if (t !== process.env.TOKEN) return res.sendStatus(401);\n  credit(req.body.id);") }), ['warning:unvalidated']);
    // not gates: req.user merely read, a key read and never compared, isAuthed() called and its result ignored
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/c', "  const u = req.user;\n  credit(req.body.id);") }), ['error:unvalidated']);
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/c', "  const k = req.headers['x-api-key'];\n  credit(req.body.id);") }), ['error:unvalidated']);
    assert.deepStrictEqual(await run({ 'a.js': route('/webhook/c', "  isAuthed(req);\n  credit(req.body.id);") }), ['error:unvalidated']);
  });

  it('a route whose path lacks webhook words but whose handler reads a provider signature header is a receiver (recall kept); /api/notify with no evidence is quiet by design', async () => {
    assert.deepStrictEqual(await run({ 'a.js': route('/payments/receive', "  const sig = req.headers['stripe-signature'];\n  credit(req.body.id);") }), ['error:never-verified']);
    // accepted recall trade: no webhook path word, no signature header, no auth => not shown to be a webhook
    assert.deepStrictEqual(await run({ 'a.js': route('/api/notify', "  credit(req.body.id);") }), []);
  });
});

