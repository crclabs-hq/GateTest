'use strict';

// Holdout 2026-11-24: authBypass was 4 of 4 false positives on repos it had
// never seen. Each shape below pairs the real holdout idiom (must stay quiet)
// with the nearest real defect (must still fire).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(files) {
  const root = makeTempDir('gt-authbypass-holdout-');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const checks = [];
  await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
  return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c)));
}
const fires = (f, route) => f.some((c) => JSON.stringify(c).includes(route));

const PY_ROUTER = [
  'from fastapi import APIRouter',
  'router = APIRouter(prefix="/private")',
  '@router.post("/users/")',
  'def create_user(user_in: dict, session):',
  '    session.add(user_in)',
  '    return user_in',
].join('\n');
const pyMain = (guard) => [
  'from app.api.routes import items, private',
  'api_router = APIRouter()',
  guard,
  '    api_router.include_router(private.router)',
].join('\n');

describe('authBypass holdout: environment-gated Python router', () => {
  it('quiet: included only under FASTAPI_ENV == "development"', async () => {
    const f = await findings({ 'app/api/routes/private.py': PY_ROUTER, 'app/api/main.py': pyMain('if settings.FASTAPI_ENV == "development":') });
    assert.equal(fires(f, '/private/users'), false, JSON.stringify(f));
  });
  it('quiet: included under ENVIRONMENT != "production"', async () => {
    const f = await findings({ 'app/api/routes/private.py': PY_ROUTER, 'app/api/main.py': pyMain('if settings.ENVIRONMENT != "production":') });
    assert.equal(fires(f, '/private/users'), false);
  });
  it('FIRES: included under a production gate', async () => {
    const f = await findings({ 'app/api/routes/private.py': PY_ROUTER, 'app/api/main.py': pyMain('if settings.ENVIRONMENT == "production":') });
    assert.equal(fires(f, '/private/users'), true);
  });
  it('FIRES: included unconditionally', async () => {
    const main = ['from app.api.routes import private', 'api_router = APIRouter()', 'api_router.include_router(private.router)'].join('\n');
    const f = await findings({ 'app/api/routes/private.py': PY_ROUTER, 'app/api/main.py': main });
    assert.equal(fires(f, '/private/users'), true);
  });
  it('FIRES: one gated include plus one plain include', async () => {
    const main = [pyMain('if settings.FASTAPI_ENV == "development":'), 'other.include_router(private.router)'].join('\n');
    const f = await findings({ 'app/api/routes/private.py': PY_ROUTER, 'app/api/main.py': main });
    assert.equal(fires(f, '/private/users'), true);
  });
});

describe('authBypass holdout: auth-flow routes', () => {
  const r = (line) => ({ 'src/routes/v1/auth.route.js': `const router = require('express').Router();\n${line}\nmodule.exports = router;\n` });
  it('quiet: POST /refresh-tokens, /forgot-password, /reset-password', async () => {
    const f = await findings(r("router.post('/refresh-tokens', validate(v), ctl.refresh);\nrouter.post('/forgot-password', validate(v), ctl.forgot);"));
    assert.equal(f.length, 0, JSON.stringify(f));
  });
  it('quiet: /auth/refresh (bare word under an auth segment)', async () => {
    const f = await findings(r("router.post('/auth/refresh', ctl.refresh);"));
    assert.equal(f.length, 0);
  });
  it('FIRES: POST /refresh-cache and /admin/reset and /db/reset', async () => {
    for (const p of ['/refresh-cache', '/admin/reset', '/db/reset', '/admin/refresh-tokens']) {
      const f = await findings(r(`router.post('${p}', ctl.go);`));
      assert.equal(fires(f, p), true, p);
    }
  });
});

const NEXT_ROUTE = (call, imp) => `${imp}\nimport { NextRequest } from 'next/server';\nexport async function ${call.method}(req: NextRequest) {\n  ${call.body}\n}\n`;

describe('authBypass holdout: check lives in an imported function', () => {
  it('quiet: GET returns getUser(), which reads the session cookie and returns null', async () => {
    const f = await findings({
      'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./*"]}}}',
      'lib/db/queries.ts': "import { cookies } from 'next/headers';\nimport { verifyToken } from '@/lib/auth/session';\nexport async function getUser() {\n  const c = (await cookies()).get('session');\n  if (!c || !c.value) return null;\n  const s = await verifyToken(c.value);\n  if (!s) return null;\n  return s.user;\n}\n",
      'app/api/user/route.ts': NEXT_ROUTE({ method: 'GET', body: 'const user = await getUser(); return Response.json(user);' }, "import { getUser } from '@/lib/db/queries';"),
    });
    assert.equal(fires(f, '/api/user'), false, JSON.stringify(f));
  });
  it('quiet: POST /api/revalidate -> revalidate(req) checks the secret in another file', async () => {
    const f = await findings({
      'lib/shopify/index.ts': "import { NextRequest, NextResponse } from 'next/server';\nexport async function revalidate(req: NextRequest) {\n  const secret = req.nextUrl.searchParams.get('secret');\n  if (!secret || secret !== process.env.SHOPIFY_REVALIDATION_SECRET) {\n    return NextResponse.json({ status: 401 });\n  }\n  return NextResponse.json({ status: 200 });\n}\n",
      'app/api/revalidate/route.ts': NEXT_ROUTE({ method: 'POST', body: 'return revalidate(req);' }, "import { revalidate } from '../../../lib/shopify';"),
    });
    assert.equal(fires(f, '/api/revalidate'), false, JSON.stringify(f));
  });
  it('FIRES: admin delete route calling an imported function that checks nothing', async () => {
    const f = await findings({
      'lib/users.ts': "import { db } from './db';\nexport async function removeUser(id: string) {\n  return db.delete('users', id);\n}\n",
      'app/api/admin/users/route.ts': NEXT_ROUTE({ method: 'DELETE', body: 'const { id } = await req.json(); await removeUser(id); return Response.json({ ok: true });' }, "import { removeUser } from '../../../../lib/users';"),
    });
    assert.equal(fires(f, '/api/admin/users'), true, JSON.stringify(f));
  });
  it('FIRES: admin route whose imported callee only reads a non-session cookie', async () => {
    const f = await findings({
      'lib/theme.ts': "import { cookies } from 'next/headers';\nexport async function wipe(id: string) {\n  const t = (await cookies()).get('theme');\n  return t;\n}\n",
      'app/api/admin/wipe/route.ts': NEXT_ROUTE({ method: 'POST', body: 'return Response.json(await wipe("x"));' }, "import { wipe } from '../../../../lib/theme';"),
    });
    assert.equal(fires(f, '/api/admin/wipe'), true, JSON.stringify(f));
  });
  it('FIRES: callee that mentions auth only in a comment', async () => {
    const f = await findings({
      'lib/users.ts': "export async function removeUser(id: string) {\n  // TODO requireAuth(id) here, status: 401\n  return db.delete('users', id);\n}\n",
      'app/api/admin/users/route.ts': NEXT_ROUTE({ method: 'DELETE', body: 'await removeUser("1"); return Response.json({});' }, "import { removeUser } from '../../../../lib/users';"),
    });
    assert.equal(fires(f, '/api/admin/users'), true);
  });
});
