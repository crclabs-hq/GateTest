'use strict';

// Corpus 2026-11-29: NodeGoat's planted A4 IDOR (app/routes/allocations.js:18) lost its finding when the
// text matcher was replaced by the AST one, because the only session read in that handler is a comment.
// The rule rests on code: a URL identity reaches the data layer in a handler that never reads the session,
// in an app that keeps that same key in its session. Each QUIET row is the nearest safe shape.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypassModule = require('../src/modules/auth-bypass');

const LOGIN = 'exports.login = (req, res) => { req.session.userId = 7; res.redirect("/"); };\n';

async function idorLines(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-idor-'));
  try {
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), body);
    }
    const checks = [];
    await new AuthBypassModule().run({ checks, addCheck(n, p) { checks.push({ n, p }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('auth-bypass:idor-shadow:')).map((c) => c.n.split(':').slice(2).join(':'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const handler = (body) => `function H(db) {\n  const dao = new Dao(db);\n  this.show = (req, res, next) => {\n${body}\n  };\n}\nmodule.exports = H;\n`;

describe('auth-bypass idor-shadow: URL identity reaches the data layer', () => {
  it('FIRES: destructured req.params.userId into a DAO call, session never read (the NodeGoat shape)', async () => {
    const h = handler('    /*\n    const { userId } = req.session;\n    */\n    const {\n      userId\n    } = req.params;\n    dao.getByUser(userId, (e, r) => res.render("a", { r }));');
    assert.deepEqual(await idorLines({ 'auth.js': LOGIN, 'routes/alloc.js': h }), ['routes/alloc.js:9']);
  });
  it('FIRES: req.params.userId read into a local that reaches the DAO', async () => {
    const h = handler('    const userId = req.params.userId;\n    dao.getByUser(userId, () => res.end());');
    assert.equal((await idorLines({ 'auth.js': LOGIN, 'routes/alloc.js': h })).length, 1);
  });
  it('QUIET: the handler compares against the session', async () => {
    const h = handler('    const { userId } = req.params;\n    if (userId !== req.session.userId) return res.sendStatus(403);\n    dao.getByUser(userId, () => res.end());');
    assert.deepEqual(await idorLines({ 'auth.js': LOGIN, 'routes/alloc.js': h }), []);
  });
  it('QUIET: the handler reads req.user', async () => {
    const h = handler('    const { userId } = req.params;\n    dao.getByUser(userId, req.user, () => res.end());');
    assert.deepEqual(await idorLines({ 'auth.js': LOGIN, 'routes/alloc.js': h }), []);
  });
  it('QUIET: the app keeps no such key in its session (nothing was ignored)', async () => {
    const h = handler('    const { userId } = req.params;\n    dao.getByUser(userId, () => res.end());');
    assert.deepEqual(await idorLines({ 'routes/alloc.js': h }), []);
  });
  it('QUIET: the value never reaches a data-layer call', async () => {
    const h = handler('    const { userId } = req.params;\n    res.render("profile", { userId });');
    assert.deepEqual(await idorLines({ 'auth.js': LOGIN, 'routes/alloc.js': h }), []);
  });
  it('QUIET: a non-identity parameter', async () => {
    const h = handler('    const { slug } = req.params;\n    dao.getBySlug(slug, () => res.end());');
    assert.deepEqual(await idorLines({ 'auth.js': LOGIN, 'routes/alloc.js': h }), []);
  });
  it('QUIET: reviewed exception marker', async () => {
    const h = handler('    const { userId } = req.params; // idor-ok\n    dao.getByUser(userId, () => res.end());');
    assert.deepEqual(await idorLines({ 'auth.js': LOGIN, 'routes/alloc.js': h }), []);
  });
});
