'use strict';
// webhookPayload: a verification is credited only when its failure EXITS the handler and the body is used only
// AFTER it (or inside the verified branch). Every rule has the real shape that must stay quiet and the shape
// beside it that must fire (doctrine 3). Work package RULES-WEBHOOK-RETRY, fixes A, B and C.
const { describe, it } = require('node:test');
const assert = require('node:assert');

const { verdict, handler, SIG } = require('./helpers/webhook-verdict');
const check = (label, body, want, file = null) => it(label, async () => {
  assert.strictEqual(await verdict(file === null ? handler(body) : file), want);
});

describe('A: handlers that verify and exit stay quiet (true negatives)', () => {
  check('custom verify*Sig helper in an exiting if', `if (!verifySig(req.rawBody, ${SIG})) return res.sendStatus(401);\n  credit(req.body.id);`, 'quiet');
  check('positive form through a variable: body used only inside the verified branch', `const ok = verifyWebhookSignature(req.rawBody, ${SIG});\n  if (ok) { credit(req.body.id); }`, 'quiet');
  check('positive form inline', `if (verifyWebhookSignature(req.rawBody, ${SIG})) {\n    credit(req.body.id);\n  }`, 'quiet');
  check('positive form whose else exits verifies the code after the if', `if (verifyWebhookSignature(req.rawBody, ${SIG})) { audit(); } else { return res.sendStatus(401); }\n  credit(req.body.id);`, 'quiet');
  check('direct header comparison that exits', "if (req.headers['x-hub-signature-256'] !== expectedHmac) return res.sendStatus(401);\n  credit(req.body.id);", 'quiet');
  check('hmac digest compared with the header', "const h = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');\n  if (h !== req.headers['x-sig']) return res.sendStatus(401);\n  credit(req.body.id);", 'quiet');
  check('header read into a name, compared with a computed value', `const s = ${SIG};\n  if (s !== computed) return res.sendStatus(401);\n  credit(req.body.id);`, 'quiet');
  check('timingSafeEqual result stored, then tested', "const ok = crypto.timingSafeEqual(Buffer.from(req.headers['x-sig']), Buffer.from(expected));\n  if (!ok) return res.sendStatus(401);\n  credit(req.body.id);", 'quiet');
  const helper = (body) => `function check(req) {\n  ${body}\n}\n${handler('if (!check(req)) return res.sendStatus(401);\n  credit(req.body.id);')}`;
  check('same-file helper wrapping timingSafeEqual of the signature header', '', 'quiet', helper("return crypto.timingSafeEqual(Buffer.from(req.headers['x-sig']), Buffer.from(SECRET));"));
  check('control: a helper that only checks the header is PRESENT proves nothing', '', 'error', helper("return Boolean(req.headers['x-sig']);"));
  check('control: a helper that compares something unrelated to the signature proves nothing', '', 'error', helper('return req.ip === ALLOWED_IP;'));
  check('control: an undefined helper (nothing to resolve) proves nothing', 'if (!check(req)) return res.sendStatus(401);\n  credit(req.body.id);', 'error');
});

describe('A controls: the lookalike that must fire', () => {
  check('positive form with a body use OUTSIDE the verified branch', `const ok = verifyWebhookSignature(req.rawBody, ${SIG});\n  if (ok) { audit(); }\n  credit(req.body.id);`, 'error');
  check('a comparison against undefined / null / a literal is a presence check, not verification', `if (${SIG} === undefined) return res.sendStatus(400);\n  credit(req.body.id);`, 'error');
  check('a not-equal test against null is a presence check, not verification', `if (${SIG} !== null) return res.sendStatus(400);\n  credit(req.body.id);`, 'error');
  check('a not-equal test against a literal is a fixed-token check, not verification of the body', `if (${SIG} !== 'sha256=abc') return res.sendStatus(401);\n  credit(req.body.id);`, 'error');
  check('a comparison of values that have nothing to do with the signature', 'if (page !== lastPage) return res.sendStatus(400);\n  credit(req.body.id);', 'error');
  check('compound positive with || lets an unverified request through', `if (verifyWebhookSignature(req.rawBody, ${SIG}) || devMode) { credit(req.body.id); }`, 'error');
  check('compound negative with && exits only when both fail', `if (!verifyWebhookSignature(req.rawBody, ${SIG}) && strict) return res.sendStatus(401);\n  credit(req.body.id);`, 'error');
  check('hmac computed, never compared', "const h = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');\n  credit(req.body.id);", 'error');
});

describe('B: only a real exit counts', () => {
  const v = `verifyWebhookSignature(req.rawBody, ${SIG})`;
  check('res.status(401) in a block without return does not stop the handler', `if (!${v}) { res.status(401); }\n  credit(req.body.id);`, 'error');
  check('res.sendStatus(401) as a single statement without return', `if (!${v}) res.sendStatus(401);\n  credit(req.body.id);`, 'error');
  check('res.status(401).send() without return', `if (!${v}) { res.status(401).send(); }\n  credit(req.body.id);`, 'error');
  check('bare next(err) without return keeps running', `if (!${v}) { next(new Error('bad')); }\n  credit(req.body.id);`, 'error');
  check('a conditional return nested in the failing branch is not an exit', `if (!${v}) { if (strict) return res.sendStatus(401); }\n  credit(req.body.id);`, 'error');
  check('exit: return res.sendStatus(401)', `if (!${v}) return res.sendStatus(401);\n  credit(req.body.id);`, 'quiet');
  check('exit: throw', `if (!${v}) throw new Error('bad');\n  credit(req.body.id);`, 'quiet');
  check('exit: return next(err)', `if (!${v}) return next(new Error('bad'));\n  credit(req.body.id);`, 'quiet');
  check('exit: next(err); return', `if (!${v}) { next(new Error('bad')); return; }\n  credit(req.body.id);`, 'quiet');
  check('exit: process.exit', `if (!${v}) { process.exit(1); }\n  credit(req.body.id);`, 'quiet');
  check('exit: ctx.throw', `if (!${v}) ctx.throw(401, 'bad');\n  credit(req.body.id);`, 'quiet');
  check('exit: fastify return reply.code(401).send()', `if (!${v}) return reply.code(401).send();\n  credit(request.body.id);`, 'quiet');
  check('exit: fastify reply.code(401).send(); return', `if (!${v}) { reply.code(401).send(); return; }\n  credit(request.body.id);`, 'quiet');
  check('a response call last in its branch, body used in the ELSE branch', `if (!${v}) { res.status(401).send(); } else { credit(req.body.id); }`, 'quiet');
  check('control: the same response call with the body used AFTER the if', `if (!${v}) { res.status(401).send(); } else { audit(); }\n  credit(req.body.id);`, 'error');
  check('a body use inside the failing branch (logging a rejected payload) is not a use of unverified data that matters', `if (!${v}) { console.warn(req.body.id); return res.sendStatus(401); }\n  credit(req.body.id);`, 'quiet');
});

describe('B: bare verifier statements and constant arguments', () => {
  check('bare verify*Signature statement, result ignored', `verifyWebhookSignature(req.rawBody, ${SIG});\n  credit(req.body.id);`, 'error');
  check('bare custom verifySig statement, result ignored', `verifySig(req.rawBody, ${SIG});\n  credit(req.body.id);`, 'error');
  check('control: a bare known THROWING verifier (constructEvent) is a gate', "stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);\n  credit(req.body.id);", 'quiet');
  check('control: assigned constructEvent is a gate too', "const event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);\n  credit(req.body.id);", 'quiet');
  check('a verifier given constants only verifies nothing about this request', "if (!verifyWebhookSignature('x', 'y')) return res.sendStatus(401);\n  credit(req.body.id);", 'error');
  check('a verifier given an UPPER_CASE constant and a literal verifies nothing', "if (!verifyWebhookSignature(SAMPLE, 'y')) return res.sendStatus(401);\n  credit(req.body.id);", 'error');
  check('control: the same verifier given the request', `if (!verifyWebhookSignature(req.rawBody, 'y')) return res.sendStatus(401);\n  credit(req.body.id);`, 'quiet');
});
