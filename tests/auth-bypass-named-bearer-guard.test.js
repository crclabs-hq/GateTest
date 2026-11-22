'use strict';

// Issue #23574, rebuilt after the review of Merjax PR #9923 failed it. A same-file middleware named
// `guard` that hands the request's Authorization header to a verifier and returns a 4xx when the
// verdict FAILS is a guard, whatever it is called. The first attempt accepted any call with two
// arguments where one was the header, and never looked at the callee or at what the branch did.
// Every quiet shape here has firing neighbours: each reviewed bypass is a test.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-named-guard-'));
  try {
    const full = path.join(root, 'src/lib/tallrig-routes.js');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const dump = (f) => f.map((x) => JSON.stringify(x)).join('|');

const routes = (guardBody, name = 'guard') => [
  "const { tallrigAuth } = require('./tallrig-auth');",
  'function mount(app, token) {',
  `  const ${name} = (req, res, next) => {`,
  ...guardBody,
  '  };',
  '  const body = express.json();',
  `  app.post('/api/heartbeat/tallrig-b', ${name}, body, (req, res) => { db.save(req.body); res.json({ ok: true }); });`,
  `  app.post('/api/page/tallrig', ${name}, body, async (req, res) => { await page(req.body); res.json({ ok: true }); });`,
  '}',
  'module.exports = { mount };',
].join('\n');

const VERIFIED = [
  '    const a = tallrigAuth(req.headers.authorization, token);',
  '    if (!a.ok) return res.status(a.status || 401).json({ error: a.error });',
  '    next();',
];
const VERIFIED_401 = VERIFIED.map((l) => l.replace('a.status || 401', '401'));

async function fires(body, name) { return (await findings(routes(body, name))).length; }

describe('authBypass: a named bearer middleware called `guard` (#23574)', () => {
  it('QUIET: `guard` verifies the Authorization header and returns 401 on failure', async () => {
    assert.equal(await fires(VERIFIED_401), 0);
  });
  it('QUIET: the same middleware named `requireTallrigToken` (the name is not the verdict)', async () => {
    assert.equal(await fires(VERIFIED_401, 'requireTallrigToken'), 0);
  });
  it('QUIET: bracket header read, awaited verifier, braced return', async () => {
    assert.equal(await fires([
      "    const v = await checkBearer(req.headers['authorization'], token);",
      '    if (!v.ok) { return res.status(401).end(); }',
      '    next();',
    ]), 0);
  });

  const FIRING = {
    'the verdict is computed and never acted on': [
      '    const a = tallrigAuth(req.headers.authorization, token);', '    next();'],
    'the failure branch only logs, then next()': [
      '    const a = tallrigAuth(req.headers.authorization, token);', "    if (!a.ok) { console.log('bad'); }", '    next();'],
    'header presence only, one argument': [
      '    const h = String(req.headers.authorization);', '    if (!h) return res.status(400).end();', '    next();'],
    'an early conditional `return next()` before the check': [
      '    if (req.query.skip) return next();',
      '    const a = tallrigAuth(req.headers.authorization, token);',
      '    if (!a.ok) return res.status(401).end();', '    next();'],
    'an unconditional `return next()` before the check': [
      '    return next();',
      '    const a = tallrigAuth(req.headers.authorization, token);',
      '    if (!a.ok) return res.status(401).end();'],
    'the rejection is inside try and `catch(e){}` swallows it': [
      '    try { const a = tallrigAuth(req.headers.authorization, token); if (!a.ok) throw new Error("x"); } catch (e) { }', '    next();'],
    '`catch(e){ return next(); }` after a rejection in try': [
      '    try { const a = tallrigAuth(req.headers.authorization, token); if (!a.ok) return res.status(401).end(); } catch (e) { return next(); }', '    next();'],
    'a parser, not a verifier: parseHeader(header, "Bearer") then 400': [
      "    const a = parseHeader(req.headers.authorization, 'Bearer');", '    if (!a) return res.status(400).end();', '    next();'],
    'a logger given the header and the ip: logIt(header, ip)': [
      '    const a = logIt(req.headers.authorization, req.ip);', '    if (!a) return res.status(400).end();', '    next();'],
    'the header compared with itself: same(h, h)': [
      '    const h = req.headers.authorization;', '    const a = same(req.headers.authorization, req.headers.authorization);', '    if (!a) return res.status(401).end();', '    next();'],
    'the rejection is on SUCCESS: if (a.ok) return 401': [
      '    const a = tallrigAuth(req.headers.authorization, token);', '    if (a.ok) return res.status(401).end();', '    next();'],
    'an effectful call before the verifier': [
      '    audit(req);',
      '    const a = tallrigAuth(req.headers.authorization, token);', '    if (!a.ok) return res.status(401).end();', '    next();'],
    'a failure branch that calls next() with no argument': [
      '    const a = tallrigAuth(req.headers.authorization, token);', '    if (!a.ok) { return next(); }'],
  };
  for (const [why, body] of Object.entries(FIRING)) {
    it(`FIRES: ${why}`, async () => {
      assert.equal(await fires(body), 1);
    });
  }

  it('QUIET: the guard is the only argument before an inline handler', async () => {
    const f = await findings([
      "const { tallrigAuth } = require('./tallrig-auth');",
      'function mount(app, token) {',
      '  const guard = (req, res, next) => {', ...VERIFIED_401, '  };',
      "  app.post('/api/heartbeat/x', guard, (req, res) => { db.save(req.body); res.json({ ok: true }); });",
      '}',
      'module.exports = { mount };',
    ].join('\n'));
    assert.equal(f.length, 0, dump(f));
  });

  it('FIRES: an unrelated imported `guard` from a library is not a same-file middleware', async () => {
    const f = await findings([
      "const { guard } = require('lodash');",
      'function mount(app) {',
      "  app.post('/api/heartbeat/x', guard, (req, res) => { db.save(req.body); res.json({ ok: true }); });",
      '}',
      'module.exports = { mount };',
    ].join('\n'));
    assert.equal(f.length, 1, dump(f));
  });
});
