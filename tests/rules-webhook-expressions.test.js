'use strict';
// webhookPayload: an exiting condition is a boolean expression over verification terms. The branch is a verified
// failure exit when the condition is TRUE whenever verification FAILS (one negated verification in a disjunction is
// enough; every conjunct of an && must be one); `!` swaps the roles (De Morgan). Each shape that must stay quiet has
// the lookalike beside it that must fire. Work package RULES-WEBHOOK-RETRY, blocker 1 and should-fix 2 and 3.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { verdict, handler, SIG } = require('./helpers/webhook-verdict');

const check = (label, body, want, file = null) => it(label, async () => {
  assert.strictEqual(await verdict(file === null ? handler(body) : file), want);
});
const HMAC = "const sig = req.headers['x-hub-signature-256'];\n  const digest = 'sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');\n  const a = Buffer.from(sig);\n  const b = Buffer.from(digest);\n";
const USE = '\n  credit(req.body.id);';

describe('exiting conditions: extra disjuncts only add reasons to exit', () => {
  check('length-mismatch variable OR !timingSafeEqual', `${HMAC}  const lenMismatch = sig.length !== digest.length;\n  if (lenMismatch || !crypto.timingSafeEqual(a, b)) return res.status(401).end();${USE}`, 'quiet');
  check('the inline form', `${HMAC}  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);${USE}`, 'quiet');
  check('missing-header check OR !verify', `${HMAC}  if (!sig || !verify(req.rawBody, sig)) return res.sendStatus(401);${USE}`, 'quiet');
  check('stale-timestamp OR !verify', `${HMAC}  if (Date.now() - ts > 300000 || !verifyWebhookSignature(req.rawBody, sig)) return res.sendStatus(401);${USE}`, 'quiet');
  check('!(lengths equal && timingSafeEqual)', `${HMAC}  if (!(a.length === b.length && crypto.timingSafeEqual(a, b))) return res.sendStatus(401);${USE}`, 'quiet');
  check('a verification variable assigned in a try, tested after', `${HMAC}  let ok = false;\n  try { ok = crypto.timingSafeEqual(a, b); } catch { ok = false; }\n  if (!ok) return res.sendStatus(401);${USE}`, 'quiet');
  check('a verification variable that combines a length test and the compare', `${HMAC}  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);\n  if (!ok) return res.sendStatus(401);${USE}`, 'quiet');
  check('!(strict && verify) exits whenever verification fails', `if (!(strict && verifyWebhookSignature(req.rawBody, ${SIG}))) return res.sendStatus(401);${USE}`, 'quiet');
});

describe('exiting conditions: the lookalike that lets an unverified request through', () => {
  check('lenMismatch && !timingSafeEqual exits only when both hold', `${HMAC}  const lenMismatch = sig.length !== digest.length;\n  if (lenMismatch && !crypto.timingSafeEqual(a, b)) return res.sendStatus(401);${USE}`, 'error');
  check('only a length test is not a signature check', `${HMAC}  if (a.length !== b.length) return res.sendStatus(401);${USE}`, 'error');
  check('a length variable alone is not a signature check', `${HMAC}  const lenMismatch = sig.length !== digest.length;\n  if (lenMismatch) return res.sendStatus(401);${USE}`, 'error');
  check('verify on SUCCESS exits: the unverified path continues', `${HMAC}  if (verify(req.rawBody, sig)) return res.sendStatus(401);${USE}`, 'error');
  check('missing-header AND !verify exits only when both fail', `${HMAC}  if (!sig && !verify(req.rawBody, sig)) return res.sendStatus(401);${USE}`, 'error');
  check('!(dev || verify) is !dev && !verify', `if (!(dev || verifyWebhookSignature(req.rawBody, ${SIG}))) return res.sendStatus(401);${USE}`, 'error');
  check('!(lengths equal || timingSafeEqual) is not a check', `${HMAC}  if (!(a.length === b.length || crypto.timingSafeEqual(a, b))) return res.sendStatus(401);${USE}`, 'error');
  check('a feature flag AND !verify', `if (process.env.VERIFY && !verifyWebhookSignature(req.rawBody, ${SIG})) return res.sendStatus(401);${USE}`, 'error');
  check('a variable assigned in a try but never tested', `${HMAC}  let ok = false;\n  try { ok = crypto.timingSafeEqual(a, b); } catch { ok = false; }${USE}`, 'error');
  check('a flag variable that is NOT a verification', `${HMAC}  let ok = false;\n  try { ok = warmCache(); } catch { ok = false; }\n  if (!ok) return res.sendStatus(401);${USE}`, 'error');
});

describe('a plain helper is a verifier by its argument (b)', () => {
  check('verify(rawBody, sig) with sig read from the signature header', `${HMAC}  if (!verify(req.rawBody, sig)) return res.sendStatus(401);${USE}`, 'quiet');
  check('verify(req): the whole request carries the headers', `if (!verify(req)) return res.sendStatus(401);${USE}`, 'quiet');
  check('control: verify of something that has nothing to do with the request or the signature', `if (!verify(plan, limits)) return res.sendStatus(401);${USE}`, 'error');
  check('control: a name that is not a verifier name, given the signature', `${HMAC}  if (!record(req.rawBody, sig)) return res.sendStatus(401);${USE}`, 'error');
  check('control: a verifier name given only constants', `if (!verify('a', 'b')) return res.sendStatus(401);${USE}`, 'error');
});

describe('the signature travels in the body (d)', () => {
  const mg = "const { timestamp, token, signature } = req.body.signature;\n  const mine = crypto.createHmac('sha256', key).update(timestamp + token).digest('hex');\n";
  check('Mailgun: fields read to verify are not an unverified use', `${mg}  if (mine !== signature) return res.sendStatus(403);\n  credit(req.body.event);`, 'quiet');
  check('control: the same reads with no comparison', `${mg}  credit(req.body.event);`, 'error');
  check('control: the compare exists but a payload field is used BEFORE it', `${mg}  credit(req.body.event);\n  if (mine !== signature) return res.sendStatus(403);`, 'error');
});

describe('an exit counts only at the handler\'s own level (should-fix 2)', () => {
  const v = `verifySignature(req)`;
  check('control: the exit at the handler level', `if (!${v}) return;${USE}`, 'quiet');
  check('a nested function declaration that checks and returns', `function inner() { if (!${v}) return; }${USE}`, 'error');
  check('a forEach callback that checks and returns', `[1].forEach(() => { if (!${v}) return; });${USE}`, 'error');
  check('a then callback that returns', `verifyAsync(req).then((ok) => { if (!ok) return; });${USE}`, 'error');
  check('an if in a nested block does not verify the code after the block', `if (process.env.CHECK) { if (!${v}) return; }${USE}`, 'error');
  check('control: an if in a try whose catch also exits verifies the code after the try', `try {\n    if (!crypto.timingSafeEqual(Buffer.from(${SIG} || ''), Buffer.from(mine(req)))) return res.sendStatus(401);\n  } catch (e) {\n    return res.sendStatus(401);\n  }${USE}`, 'quiet');
});

describe('throwing verifiers and provider names (should-fix 3)', () => {
  for (const name of ['assertValidSignature', 'ensureWebhookSignature', 'requireValidSignature', 'verifyOrThrow']) {
    check(`bare ${name}(req) is a throwing verifier`, `${name}(req);${USE}`, 'quiet');
  }
  check('control: a bare boolean-style checker ignored', `checkWebhookSignature(req);${USE}`, 'error');
  check('control: a bare throwing verifier in a try whose catch falls through', `try { assertValidSignature(req); } catch (e) { log(e); }${USE}`, 'error');
  check('twilio.validateRequest in an exiting condition', `if (!twilio.validateRequest(token, req.headers['x-twilio-signature'], url, req.body)) return res.sendStatus(403);${USE}`, 'quiet');
  check('isFromStripe(req) in an exiting condition', `if (!isFromStripe(req)) return res.sendStatus(401);${USE}`, 'quiet');
  check('the verification in an else-if whose earlier branch exits', `const sig = ${SIG};\n  if (!sig) {\n    return res.sendStatus(400);\n  } else if (!verifySignature(req.rawBody, sig)) {\n    return res.sendStatus(401);\n  }${USE}`, 'quiet');
  check('control: an else-if whose earlier branch does not exit', `const sig = ${SIG};\n  if (!sig) {\n    log('no signature');\n  } else if (!verifySignature(req.rawBody, sig)) {\n    return res.sendStatus(401);\n  }${USE}`, 'error');
});

describe('route-level evidence is the gated warning (should-fix 3)', () => {
  const route = (head, extra = '') => `${head}app.post('/webhook/x', ${extra} async (req, res) => {\n  credit(req.body.id);\n  res.sendStatus(200);\n});\n`;
  check('router.use(verifyWebhookSignature) registered before the route', '', 'warning', route('router.use(verifyWebhookSignature);\n'));
  check('control: router.use(express.json()) is no verification', '', 'error', route('router.use(express.json());\n'));
  check('control: the verifier registered AFTER the route does not run first', '', 'error', route('', '') + 'router.use(verifyWebhookSignature);\n');
  check('a wrapper higher-order function app.post(path, withSignature(handler))', '', 'warning', "app.post('/webhook/x', withSignature(async (req, res) => {\n  credit(req.body.id);\n}));\n");
  check('control: a wrapper that is not about signatures', '', 'error', "app.post('/webhook/x', withRetry(async (req, res) => {\n  credit(req.body.id);\n}));\n");
  const nest = (guard) => `@Controller('hooks')\nexport class H {\n  ${guard}\n  @Post('webhook')\n  handle(@Req() req) {\n    credit(req.body.id);\n  }\n}\n`;
  check('Nest @UseGuards(SignatureGuard)', '', 'warning', nest('@UseGuards(SignatureGuard)'));
  check('control: Nest @UseGuards(RolesGuard)', '', 'error', nest('@UseGuards(RolesGuard)'));
});

describe('the raw body is read before the check (Hono, should-fix 3)', () => {
  const hono = (body) => `app.post('/webhook', async (c) => {\n${body}\n  return c.json({ ok: true });\n});\n`;
  check('const body = await c.req.json() then verify then use', '', 'quiet', hono("  const body = await c.req.json();\n  if (!verifySignature(c)) return c.text('bad', 401);\n  credit(body.id);"));
  check('control: the parsed value is used before the check', '', 'error', hono("  const body = await c.req.json();\n  credit(body.id);\n  if (!verifySignature(c)) return c.text('bad', 401);"));
});

