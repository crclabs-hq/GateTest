'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const readWeb = (rel) => fs.readFileSync(path.join(WEB, ...rel.split('/')), 'utf8');

describe('Phase A3 — admin session isolation and /admin/* server-side redirect gate', () => {
  it('getAdminLoginFromCookiesAsync ONLY accepts DB-backed admin sessions (never escalates from stateless customer cookies)', () => {
    const src = readWeb('app/lib/admin-session.ts');
    const fn = src.slice(src.indexOf('export async function getAdminLoginFromCookiesAsync'));
    assert.match(fn, /return getAdminSessionLoginAsync\(cookieStore\)/);
    assert.doesNotMatch(fn, /getCustomerAdminStatus/);
  });

  it('adminStepUpBindingAsync binds ONLY to active DB-backed admin sessions (never customer cookie hashes)', () => {
    const src = readWeb('app/lib/admin-session.ts');
    const start = src.indexOf('export async function adminStepUpBindingAsync');
    const end = src.indexOf('export async function revokeCurrentAdminSession');
    const fn = src.slice(start, end);
    assert.match(fn, /admin:\$\{payload\.j\}/);
    assert.doesNotMatch(fn, /customer:/);
  });

  it('website/proxy.ts forwards x-pathname and website/app/admin/layout.tsx redirects unauthenticated /admin/* subpages', () => {
    const proxy = readWeb('proxy.ts');
    assert.match(proxy, /requestHeaders\.set\("x-pathname",\s*request\.nextUrl\.pathname\)/);

    const layout = readWeb('app/admin/layout.tsx');
    assert.match(layout, /import\s*\{\s*cookies,\s*headers\s*\}\s*from\s*"next\/headers"/);
    assert.match(layout, /import\s*\{\s*redirect\s*\}\s*from\s*"next\/navigation"/);
    assert.match(layout, /reqHeaders\.get\("x-pathname"\)/);
    assert.match(layout, /if\s*\(!adminLogin && !isPublicAdminEntry\)\s*\{\s*redirect\("\/admin"\);/);
  });

  it('admin-auth.ts legacy clear-cookie sets Secure in production', () => {
    const src = readWeb('app/lib/admin-auth.ts');
    const start = src.indexOf('export function buildAdminClearCookieHeader');
    const end = src.indexOf('export async function adminCredentialKindAsync');
    const fn = src.slice(start, end);
    assert.match(fn, /NODE_ENV === "production".*Secure/);
  });

  it('Google OAuth callback mints revocable DB admin session ONLY when next targets /admin and email is verified+allowlisted', () => {
    const src = readWeb('app/api/auth/google/callback/route.ts');
    assert.match(src, /wantsAdmin\s*=\s*Boolean\(next && \(next === "\/admin" \|\| next\.startsWith\("\/admin\/"\)\)\)/);
    assert.match(src, /issueAdminSession\(email\.trim\(\)\.toLowerCase\(\),\s*"email"\)/);
    assert.match(src, /admin_session_unavailable/);
  });
});
