'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const AuthBypassDetector = require('../src/modules/auth-bypass');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function run(projectRoot) {
  const mod = new AuthBypassDetector();
  const result = makeResult();
  await mod.run(result, { projectRoot });
  return result;
}

describe('AST Auth Bypass & IDOR Prover — control pairs (ParseIndex)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ast-auth-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE + NEGATIVE: function-scoped AST IDOR catches aliased/req.user override and eliminates sibling-function FP', async () => {
    write(tmp, 'src/idor-bad.js', [
      'function updateProfile(req, res) {',
      '  let { userId: actorId } = req.session;',
      '  actorId = req.body.userId;',
      '  return db.update(actorId, req.body);',
      '}',
      'function viewInvoice(req, res) {',
      '  let uid = req.user.id;',
      '  uid = req.params.id;',
      '  return db.findInvoice(uid);',
      '}',
    ].join('\n'));

    write(tmp, 'src/sibling-safe.js', [
      'function handlerA(req, res) {',
      '  const { userId } = req.session;',
      '  return res.json({ userId });',
      '}',
      'function handlerB(req, res) {',
      '  const { userId } = req.params;',
      '  return res.json({ publicProfile: userId });',
      '}',
    ].join('\n'));

    const r = await run(tmp);
    const idorHits = r.checks.filter((c) => !c.passed && c.name.startsWith('auth-bypass:idor-shadow:'));
    assert.equal(idorHits.length, 2, JSON.stringify(idorHits));
    assert.ok(idorHits.some((h) => h.file === 'src/idor-bad.js' && h.line === 3));
    assert.ok(idorHits.some((h) => h.file === 'src/idor-bad.js' && h.line === 8));
    assert.equal(idorHits.some((h) => h.file === 'src/sibling-safe.js'), false, 'sibling handlers must not cross-contaminate');
  });

  it('POSITIVE + NEGATIVE: constant-path and chained router.route() endpoints', async () => {
    write(tmp, 'src/routes-bad.js', [
      'const express = require("express");',
      'const router = express.Router();',
      'const ADMIN_DELETE = "/api/admin/users";',
      'router.delete(ADMIN_DELETE, async (req, res) => {',
      '  await db.deleteAll();',
      '  res.json({ ok: true });',
      '});',
      'router.route("/api/admin/settings").post(async (req, res) => {',
      '  await db.saveSettings(req.body);',
      '  res.json({ ok: true });',
      '});',
      'module.exports = router;',
    ].join('\n'));

    write(tmp, 'src/routes-good.js', [
      'const express = require("express");',
      'const router = express.Router();',
      'const ADMIN_DELETE = "/api/admin/users";',
      'router.delete(ADMIN_DELETE, requireAuth, async (req, res) => {',
      '  await db.deleteAll();',
      '  res.json({ ok: true });',
      '});',
      'router.route("/api/admin/settings").post(requireAdmin, async (req, res) => {',
      '  await db.saveSettings(req.body);',
      '  res.json({ ok: true });',
      '});',
      'module.exports = router;',
    ].join('\n'));

    const r = await run(tmp);
    const badHit = r.checks.find((c) => !c.passed && c.name === 'auth-bypass:src/routes-bad.js');
    const goodHit = r.checks.find((c) => !c.passed && c.name === 'auth-bypass:src/routes-good.js');
    assert.ok(badHit, 'expected unprotected constant-path and chained routes to be flagged');
    assert.equal(badHit.details.length, 2, JSON.stringify(badHit.details));
    assert.equal(badHit.severity, 'error');
    assert.equal(goodHit, undefined, 'auth-guarded constant-path and chained routes must stay quiet');
  });

  it('POSITIVE + NEGATIVE: Next.js App Router aliased & re-exported route handlers', async () => {
    write(tmp, 'app/api/admin/export/route.ts', [
      'async function handlePost(req: Request) {',
      '  const body = await req.json();',
      '  return Response.json({ exported: body });',
      '}',
      'async function handleDelete(req: Request) {',
      '  return Response.json({ deleted: true });',
      '}',
      'export const POST = handlePost;',
      'export { handleDelete as DELETE };',
    ].join('\n'));

    write(tmp, 'app/api/admin/safe/route.ts', [
      'async function handlePost(req: Request) {',
      '  const session = await getServerSession();',
      '  if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });',
      '  return Response.json({ ok: true });',
      '}',
      'export const POST = handlePost;',
    ].join('\n'));

    write(tmp, 'app/api/[...notFound]/route.ts', [
      'function notFound(req: Request) {',
      '  return Response.json({ error: "not_found" }, { status: 404 });',
      '}',
      'export const GET = notFound;',
      'export const POST = notFound;',
    ].join('\n'));

    const r = await run(tmp);
    const badHit = r.checks.find((c) => !c.passed && c.name === 'auth-bypass:app/api/admin/export/route.ts');
    const goodHit = r.checks.find((c) => !c.passed && c.name === 'auth-bypass:app/api/admin/safe/route.ts');
    const notFoundHit = r.checks.find((c) => !c.passed && c.name === 'auth-bypass:app/api/[...notFound]/route.ts');
    assert.ok(badHit, 'expected aliased and re-exported Next.js handlers without auth to be flagged');
    assert.equal(badHit.details.length, 2, JSON.stringify(badHit.details));
    assert.equal(badHit.severity, 'error');
    assert.equal(goodHit, undefined, 'authenticated aliased Next.js handler must stay quiet');
    assert.equal(notFoundHit, undefined, 'synchronous 404-only catch-all stub must stay quiet');
  });
});
