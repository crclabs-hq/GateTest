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

describe('authBypass: a named bearer middleware called `guard` (#23574)', () => {
  it('QUIET: `guard` verifies the Authorization header and returns 401 on failure', async () => {
    const f = await findings(routes(VERIFIED_401));
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: the same middleware named `requireTallrigToken` (the name is not the verdict)', async () => {
    const f = await findings(routes(VERIFIED_401, 'requireTallrigToken'));
    assert.equal(f.length, 0, dump(f));
  });
  it('QUIET: bracket header read, awaited verifier, braced return', async () => {
    const f = await findings(routes([
      "    const v = await checkBearer(req.headers['authorization'], token);",
      '    if (!v.ok) { return res.status(401).end(); }',
      '    next();',
    ]));
    assert.equal(f.length, 0, dump(f));
  });

  const FIRING = {
    'the failure branch only logs, then next()': [
      '    const a = tallrigAuth(req.headers.authorization, token);', "    if (!a.ok) { console.log('bad'); }", '    next();'],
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
      const f = await findings(routes(body));
      assert.equal(f.length, 1, dump(f));
    });
  }

  it('FIRES: the verdict is computed but never acted on', async () => {
    const f = await findings(routes([
      '    const a = tallrigAuth(req.headers.authorization, token);',
      '    next();',
    ]));
    assert.equal(f.length, 1, dump(f));
  });

  it('FIRES: the failure branch calls next() and lets the request through', async () => {
    const f = await findings(routes([
      '    const a = tallrigAuth(req.headers.authorization, token);',
      '    if (!a.ok) { log(a.error); }',
      '    next();',
    ]));
    assert.equal(f.length, 1, dump(f));
  });

  it('FIRES: header presence only (nothing compares it to a secret)', async () => {
    const f = await findings(routes([
      '    const h = String(req.headers.authorization);',
      '    if (!h) return res.status(400).end();',
      '    next();',
    ]));
    assert.equal(f.length, 1, dump(f));
  });

  it('FIRES: the header is only logged', async () => {
    const f = await findings(routes([
      '    const a = logHeader(req.method);',
      '    if (!a) return res.status(400).end();',
      '    next();',
    ]));
    assert.equal(f.length, 1, dump(f));
  });

  it('FIRES: a parser handed a scheme literal verifies nothing (presence only)', async () => {
    const f = await findings(routes([
      "    const t = extractToken(req.headers.authorization, 'Bearer');",
      '    if (!t) return res.status(401).end();',
      '    next();',
    ]));
    assert.equal(f.length, 1, dump(f));
  });

  it('FIRES: a parser handed an options object verifies nothing (presence only)', async () => {
    const f = await findings(routes([
      '    const t = parse(req.headers.authorization, {strict:false});',
      '    if (!t) return res.status(401).end();',
      '    next();',
    ]));
    assert.equal(f.length, 1, dump(f));
  });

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

// A status taken from the verdict (`res.status(a.status)`) and verification inline in the handler (b179ddaf5's shapes).
const inline = (body) => [
  "const { tallrigAuth } = require('./tallrig-auth');",
  'function mount(app, token, cfg) {',
  "  app.post('/api/heartbeat/tallrig-b', async (req, res) => {",
  ...body,
  '    db.save(req.body); res.json({ ok: true });',
  '  });',
  '}',
  'module.exports = { mount };',
].join('\n');
const fireCount = async (src) => (await findings(src)).length;

describe('authBypass: a refusal status taken from the verdict, and a handler that verifies inline', () => {
  const VERDICT = ['    const a = tallrigAuth(req.headers.authorization, token);'];
  for (const [label, stmt] of [
    ['res.status(a.status)', '    if (!a.ok) return res.status(a.status).json({ error: a.error });'],
    ['res.sendStatus(a.status)', '    if (!a.ok) return res.sendStatus(a.status);'],
    ['res.status(a.status || 401)', '    if (!a.ok) return res.status(a.status || 401).end();'],
  ]) {
    it(`QUIET: named guard denying with ${label}`, async () => {
      const f = await findings(routes([...VERDICT, stmt, '    next();']));
      assert.equal(f.length, 0, dump(f));
    });
    it(`QUIET: inline handler denying with ${label}`, async () => {
      assert.equal(await fireCount(inline([...VERDICT, stmt])), 0);
    });
  }
  it('QUIET: inline handler verifies and returns a literal 401', async () => {
    assert.equal(await fireCount(inline([...VERDICT, '    if (!a.ok) return res.status(401).end();'])), 0);
  });

  const FIRING = {
    "a status that is not the verdict's (cfg.code)": ['    if (!a.ok) return res.status(cfg.code).end();'],
    'a status read from another binding (b.status)': ['    if (!a.ok) return res.status(b.status).end();'],
    "a sendStatus that is not the verdict's": ['    if (!a.ok) return res.sendStatus(cfg.code);'],
    'the rejection is on SUCCESS': ['    if (a.ok) return res.status(401).end();'],
    'an else lets a failure continue': ['    if (!a.ok) return res.status(401).end(); else next();'],
  };
  for (const [label, rest] of Object.entries(FIRING)) {
    it(`FIRES: named guard, ${label}`, async () => {
      const f = await findings(routes([...VERDICT, ...rest, '    next();']));
      assert.equal(f.length, 1, dump(f));
    });
    it(`FIRES: inline handler, ${label}`, async () => {
      assert.equal(await fireCount(inline([...VERDICT, ...rest])), 1);
    });
  }
  it('FIRES: inline handler whose verdict is never acted on', async () => {
    assert.equal(await fireCount(inline(VERDICT)), 1);
  });
  it('FIRES: inline handler with an effectful call before the verifier', async () => {
    assert.equal(await fireCount(inline(['    await audit.log(req.body);', ...VERDICT, '    if (!a.ok) return res.status(401).end();'])), 1);
  });
  it('FIRES: inline handler with a one-argument (presence only) read', async () => {
    assert.equal(await fireCount(inline(['    const a = tallrigAuth(req.headers.authorization);', '    if (!a.ok) return res.status(401).end();'])), 1);
  });
  it('FIRES: inline handler, the denial is inside try with a swallowing catch', async () => {
    assert.equal(await fireCount(inline(['    try {', ...VERDICT, '    if (!a.ok) return res.status(401).end();', '    } catch (e) {}'])), 1);
  });
});
