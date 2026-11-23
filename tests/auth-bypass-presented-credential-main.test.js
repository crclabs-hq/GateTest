'use strict';

// Carried over from main when PR 9982 merged main: the denial must name a literal 4xx (the verdict's own status field can be 200).
// Issue #23574: a same-file middleware named `guard` that hands the request's
// Authorization header to a verifier and returns a 4xx when the verdict fails
// is a guard, whatever it is called. The verdict used to depend on the
// identifier (`requireTallrigToken` was quiet, `guard` fired). Every quiet
// shape has a firing neighbour: a presence-only check, an ignored verdict,
// a header that is only logged.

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
  '    if (!a.ok) return res.status(401).json({ error: a.error });',
  '    next();',
];

describe('authBypass: a named bearer middleware called `guard` (#23574)', () => {
  it('QUIET: `guard` verifies the Authorization header and returns on failure', async () => {
    const f = await findings(routes(VERIFIED));
    assert.equal(f.length, 0, dump(f));
  });

  it('QUIET: the same middleware named `requireTallrigToken` (the name is not the verdict)', async () => {
    const f = await findings(routes(VERIFIED, 'requireTallrigToken'));
    assert.equal(f.length, 0, dump(f));
  });

  it('QUIET: bracket header read and an awaited verifier', async () => {
    const f = await findings(routes([
      "    const v = await checkBearer(req.headers['authorization'], token);",
      '    if (!v.ok) { return res.status(401).end(); }',
      '    next();',
    ]));
    assert.equal(f.length, 0, dump(f));
  });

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
});
