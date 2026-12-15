'use strict';

// KI 265 (GT-F.263): a guard recognised by NAME must, when its definition is
// readable, contain a rejecting branch. Control pairs: no-op guard flagged,
// real guard quiet, unresolvable (imported elsewhere) guard unchanged.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const AuthBypass = require('../src/modules/auth-bypass');
const { makeTempDir } = require('./helpers/tmp-dir');

async function scan(files) {
  const root = makeTempDir('gt-authbypass-guardbody-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const checks = [];
  await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c)));
}

const NOOP = 'function requireAdmin(req, res, next) { next(); }\n';
const REAL_401 = 'function requireAdmin(req, res, next) {\n  if (!req.user) return res.status(401).json({ error: "no" });\n  next();\n}\n';
const REAL_THROW = 'function requireAdmin(req) {\n  if (!req.user) throw new Error("unauthorized");\n}\n';
const REAL_NEXT_ERR = 'function requireAdmin(req, res, next) {\n  if (!req.user) return next(new Error("no"));\n  next();\n}\n';
const REAL_REDIRECT = 'function requireAdmin(req, res, next) {\n  if (!req.user) return res.redirect("/login");\n  next();\n}\n';
const REAL_STATUS_VAR = 'function requireAdmin(req, res, next) {\n  if (!req.user) { res.statusCode = code; return; }\n  next();\n}\n';
const MW = (def) => `const express = require('express');\nconst app = express();\n${def}app.delete('/api/users/:id', requireAdmin, async (req, res) => {\n  await db.users.remove(req.params.id);\n  res.json({ ok: true });\n});\n`;
const INLINE = (def) => `const express = require('express');\nconst app = express();\n${def}app.delete('/api/users/:id', async (req, res) => {\n  requireAdmin(req, res);\n  await db.users.remove(req.params.id);\n  res.json({ ok: true });\n});\n`;

describe('authBypass (KI 265): named guard must prove a rejecting branch', () => {
  it('FLAGS a no-op requireAdmin used as route middleware', async () => {
    assert.ok((await scan({ 'server.js': MW(NOOP) })).length > 0);
  });
  it('FLAGS a no-op requireAdmin called inside the handler', async () => {
    assert.ok((await scan({ 'server.js': INLINE(NOOP) })).length > 0);
  });
  it('QUIET: real requireAdmin returning 401 as middleware', async () => {
    assert.equal((await scan({ 'server.js': MW(REAL_401) })).length, 0);
  });
  for (const [name, def] of [['throw', REAL_THROW], ['next(err)', REAL_NEXT_ERR], ['redirect', REAL_REDIRECT], ['non-literal statusCode assignment', REAL_STATUS_VAR]]) {
    it(`QUIET: real requireAdmin rejecting by ${name}`, async () => {
      assert.equal((await scan({ 'server.js': MW(def) })).length, 0);
    });
  }
  const guard = (body) => `function requireAdmin(req, res, next) {\n  ${body}\n}\n`;
  // A guard that withholds next() on failure hangs the request: it denies.
  for (const body of [
    'if (req.headers.k === process.env.K) next();',
    'if (req.headers.k === process.env.K) { next(); }',
    'if (req.headers.k === process.env.K)\n    next();',
    'if (req.headers.k !== process.env.K) return;\n  next();',
    'if (req.headers.k !== process.env.K) { console.log("denied"); return; }\n  next();',
    'req.headers.k === process.env.K && next();',
  ]) {
    it(`QUIET: guard that withholds next(): ${body.replace(/\s+/g, ' ')}`, async () => {
      assert.equal((await scan({ 'server.js': MW(guard(body)) })).length, 0);
    });
  }
  for (const body of [
    'return next();',
    'next(); return;',
    'console.log("admin")\n  next()',
    'const t = 1\n  next()',
    'if (req.headers.k) { req.k = 1; }\n  next();',
    'if (req.headers.k) { next(); return; }\n  next();',
  ]) {
    it(`FLAGS guard that always reaches next(): ${body.replace(/\s+/g, ' ')}`, async () => {
      assert.ok((await scan({ 'server.js': MW(guard(body)) })).length > 0);
    });
  }
  it('QUIET: guard imported from an unresolvable module keeps name-only behaviour', async () => {
    const src = "const express = require('express');\nconst { requireAdmin } = require('some-pkg');\nconst app = express();\napp.delete('/api/users/:id', requireAdmin, async (req, res) => {\n  await db.users.remove(req.params.id);\n  res.json({ ok: true });\n});\n";
    assert.equal((await scan({ 'server.js': src })).length, 0);
  });
});
