'use strict';
// webhookPayload: a name that holds the request body is the body. The declaration that reads it is not a use (raw-body
// verification needs it); any later use of the name, outside the verification itself, is. Work package
// RULES-WEBHOOK-RETRY, should-fix 1.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { verdict, handler, SIG } = require('./helpers/webhook-verdict');
const { maskSource } = require('../src/core/source-strip');
const { verifiesBeforeUse } = require('../src/core/webhook-verification');

const check = (label, body, want) => it(label, async () => {
  assert.strictEqual(await verdict(handler(body)), want);
});
const GATE = `if (!verifySignature(req.rawBody, ${SIG})) return res.sendStatus(401);`;

describe('a body alias used BEFORE the verification fires', () => {
  check('destructure, use, then verify', `const { id } = req.body;\n  credit(id);\n  ${GATE}`, 'error');
  check('alias, member use, then verify', `const event = req.body;\n  handle(event.type);\n  ${GATE}`, 'error');
  check('alias passed whole to a call, then verify', `const body = req.body;\n  db.insert(body);\n  ${GATE}`, 'error');
  check('const x = await req.json() used before the check', `const data = await req.json();\n  credit(data.id);\n  ${GATE}`, 'error');
  check('ctx.request.body alias used before the check', `const payload = ctx.request.body;\n  credit(payload.id);\n  ${GATE}`, 'error');
});

describe('the analysis itself (the module only asks for handlers that read the body)', () => {
  const ask = (src) => verifiesBeforeUse(maskSource(src, 'a.js'), src);
  it('JSON.parse(rawBody) used before the check is a use; used after it is not', () => {
    assert.strictEqual(ask(`{ const event = JSON.parse(req.rawBody); credit(event.id); ${GATE} }`), false);
    assert.strictEqual(ask(`{ ${GATE} const event = JSON.parse(req.rawBody); credit(event.id); }`), true);
  });
});

describe('the declaration itself, and the verification, are not uses', () => {
  check('control: destructure, verify and exit, then use', `const { id } = req.body;\n  ${GATE}\n  credit(id);`, 'quiet');
  check('control: alias, verify and exit, then use', `const event = req.body;\n  ${GATE}\n  handle(event.type);`, 'quiet');
  check('passing the aliased body INTO the verifier is not a use', `const body = req.body;\n  if (!verifySignature(body, ${SIG})) return res.sendStatus(401);\n  db.insert(body);`, 'quiet');
  check('computing the HMAC over the aliased body is not a use', `const body = req.body;\n  const mine = crypto.createHmac('sha256', secret).update(JSON.stringify(body)).digest('hex');\n  if (mine !== ${SIG}) return res.sendStatus(401);\n  db.insert(body);`, 'quiet');
  check('control: the body is passed to the verifier and ALSO stored first', `const body = req.body;\n  db.insert(body);\n  if (!verifySignature(body, ${SIG})) return res.sendStatus(401);`, 'error');
});

describe('no verification at all still fires', () => {
  check('destructure and use, nothing checks', 'const { id } = req.body;\n  credit(id);', 'error');
  check('alias and use, nothing checks', 'const event = req.body;\n  credit(event.id);', 'error');
});
