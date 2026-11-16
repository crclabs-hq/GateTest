'use strict';
// webhookPayload: ordering and scope of a verification, and hostile shapes. These cases pin the two
// properties every other case leans on: the exit requirement and the verify-before-use ordering.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { verdict, handler, SIG } = require('./helpers/webhook-verdict');

const check = (label, body, want, file = null) => it(label, async () => {
  assert.strictEqual(await verdict(file === null ? handler(body) : file), want);
});

describe('C: ordering, scope and comments', () => {
  const v = `verifyWebhookSignature(req.rawBody, ${SIG})`;
  check('verification AFTER the body use is not credited', `credit(req.body.id);\n  if (!${v}) return res.sendStatus(401);`, 'error');
  check('control: the same lines in the right order', `if (!${v}) return res.sendStatus(401);\n  credit(req.body.id);`, 'quiet');
  check('a use before the gate and another after: still unverified', `audit(req.body.id);\n  if (!${v}) return res.sendStatus(401);\n  credit(req.body.id);`, 'error');
  check('a failure that only logs is not an exit', `const ok = ${v};\n  if (!ok) console.warn('bad sig');\n  credit(req.body.id);`, 'error');
  check('ok || res.sendStatus(401) is not an exit', `const ok = ${v};\n  ok || res.sendStatus(401);\n  credit(req.body.id);`, 'error');
  check('constructEvent in a try whose catch falls through', "let event;\n  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret); } catch (e) { console.log(e); }\n  credit(req.body.id);", 'error');
  check('control: constructEvent in a try whose catch exits', "let event;\n  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret); } catch (e) { return res.status(400).send('bad'); }\n  credit(event.data.object.id);", 'quiet');
  check('a verifier named only in a comment is not verification', `// if (!${v}) return res.sendStatus(401);\n  credit(req.body.id);`, 'error');
  check('a verifier named only in a string is not verification', `const note = "if (!${v}) return";\n  credit(req.body.id);`, 'error');
  check('verification in ANOTHER handler does not cover this one', handler('credit(req.body.id);'), 'error', `${handler(`if (!${v}) return res.sendStatus(401);\n  credit(req.body.id);`)}app.post('/webhook/y', (req, res) => {\n  credit(req.body.id);\n});\n`);
  check('an auth gate whose failure only sets a status is not a gate (error, not warning)', 'if (!isAuthed(req)) { res.status(401); }\n  credit(req.body.id);', 'error');
  check('control: an auth gate that returns is the gated warning', 'if (!isAuthed(req)) return res.sendStatus(401);\n  credit(req.body.id);', 'warning');
});

describe('hostile shapes stay within counted steps', () => {
  it('a webhook FILE of 20,000 exit-ifs finishes; the verification covers the use after it, an unrelated check does not', async () => {
    const mk = (fn) => `async function handle(req, res) {\n${Array.from({ length: 20000 }, (_, i) => `  if (!${fn}(x${i})) return;`).join('\n')}\n  credit(req.body.id);\n}\n`;
    assert.strictEqual(await verdict(mk('verifySig'), 'webhook-h.js'), 'quiet');
    assert.strictEqual(await verdict(mk('isReady'), 'webhook-h.js'), 'error');
  });
});
